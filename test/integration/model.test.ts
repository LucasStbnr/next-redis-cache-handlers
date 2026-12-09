import fc from 'fast-check';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IsrOracle, TagOracle, UseCacheOracle, interpretIncremental } from '../support/oracle';
import { Clock, createInstance, fetchValue, newClient, pageValue, readStream, uniquePrefix, useCacheEntry } from '../support/handlers';

/**
 * Model-based test (TanStack-Oracles style): random histories of operations are
 * run against THREE handler instances (three Redis connections = three
 * Next.js servers) and against ONE in-memory oracle. Every observation must
 * match the oracle; fast-check shrinks any failing history to a minimal one.
 */

const INSTANCES = 3;
const isrKeys = ['/route-cache/app_page/h1/products', '/route-cache/app_page/h1/home', 'fetch-3f2a9c'];
const ucKeys = ['["build",["fn-a"],[]]', '["build",["fn-b"],[1]]'];
const tags = ['product', 'catalog', '_N_T_/products', '_N_T_/layout'];
const softTagSets = [[], ['_N_T_/products'], ['_N_T_/layout', '_N_T_/products']];

type Op =
  | { type: 'isrSet'; inst: number; key: number; kind: 'FETCH' | 'APP_PAGE'; tags: string[]; revalidate: number | false }
  | { type: 'isrGet'; inst: number; key: number; soft: number }
  | { type: 'ucSet'; inst: number; key: number; tags: string[]; revalidate: number; expire: number }
  | { type: 'ucGet'; inst: number; key: number; soft: number }
  | { type: 'ucExpiration'; inst: number; soft: number }
  | { type: 'invalidate'; inst: number; tags: string[]; profile: 'immediate' | number | 'no-expire' }
  | { type: 'advance'; ms: number };

const inst = fc.integer({ min: 0, max: INSTANCES - 1 });
const tagList = fc.subarray(tags, { minLength: 0, maxLength: 3 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    type: fc.constant('isrSet' as const),
    inst,
    key: fc.integer({ min: 0, max: isrKeys.length - 1 }),
    kind: fc.constantFrom('FETCH' as const, 'APP_PAGE' as const),
    tags: tagList,
    revalidate: fc.constantFrom<number | false>(false, 1, 60, 3600),
  }),
  fc.record({ type: fc.constant('isrGet' as const), inst, key: fc.integer({ min: 0, max: isrKeys.length - 1 }), soft: fc.integer({ min: 0, max: softTagSets.length - 1 }) }),
  fc.record({
    type: fc.constant('ucSet' as const),
    inst,
    key: fc.integer({ min: 0, max: ucKeys.length - 1 }),
    tags: tagList,
    revalidate: fc.constantFrom(1, 60, 900),
    expire: fc.constantFrom(0, 60, 3600, 31_536_000),
  }),
  fc.record({ type: fc.constant('ucGet' as const), inst, key: fc.integer({ min: 0, max: ucKeys.length - 1 }), soft: fc.integer({ min: 0, max: softTagSets.length - 1 }) }),
  fc.record({ type: fc.constant('ucExpiration' as const), inst, soft: fc.integer({ min: 0, max: softTagSets.length - 1 }) }),
  fc.record({
    type: fc.constant('invalidate' as const),
    inst,
    tags: fc.subarray(tags, { minLength: 1, maxLength: 2 }),
    profile: fc.constantFrom<'immediate' | number | 'no-expire'>('immediate', 0, 60, 31_536_000, 'no-expire'),
  }),
  fc.record({ type: fc.constant('advance' as const), ms: fc.constantFrom(500, 2_000, 61_000, 601_000, 3_601_000) }),
);

describe('multi-instance model (real Redis)', () => {
  let clients: Redis[];
  beforeAll(() => {
    clients = Array.from({ length: INSTANCES }, () => newClient());
  });
  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  it('a cluster of instances behaves like one Next.js cache', async () => {
    let runs = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 35 }), async (ops) => {
        const clock = new Clock(Date.now());
        const prefix = uniquePrefix(`model${runs++}`);
        const instances = clients.map((c) => createInstance(c, prefix, clock, { isr: { defaultStaleAge: 600 } }));
        const tagOracle = new TagOracle();
        const isr = new IsrOracle(tagOracle, { defaultStaleAge: 600, fetchStaleRetentionSeconds: 31_536_000 });
        const uc = new UseCacheOracle(tagOracle);
        let seq = 0;

        for (const o of ops) {
          // Strictly increasing time: two events in the same millisecond are ambiguous by design.
          clock.advance(1 + (seq % 3));
          const now = clock.now();
          const marker = `v${seq++}`;
          switch (o.type) {
            case 'isrSet': {
              const key = isrKeys[o.key]!;
              // patch-fetch never stores `false`: it normalises to CACHE_ONE_YEAR_SECONDS.
              if (o.kind === 'FETCH' && o.revalidate === false) o.revalidate = 31_536_000;
              const handler = instances[o.inst]!.isr;
              if (o.kind === 'FETCH') {
                await handler.set(key, fetchValue(marker, o.revalidate), { fetchCache: true, tags: o.tags, revalidate: o.revalidate });
              } else {
                await handler.set(key, pageValue(marker, o.tags), { cacheControl: { revalidate: o.revalidate, expire: 31_536_000 } });
              }
              isr.set(key, { marker, kind: o.kind, writtenAt: now, revalidate: o.revalidate, tags: o.tags });
              break;
            }
            case 'isrGet': {
              const key = isrKeys[o.key]!;
              const soft = softTagSets[o.soft]!;
              const result = await instances[o.inst]!.isr.get(key, { softTags: soft });
              expect(interpretIncremental(result as never, now)).toEqual(isr.get(key, soft, now));
              break;
            }
            case 'ucSet': {
              const key = ucKeys[o.key]!;
              await instances[o.inst]!.uc.set(key, Promise.resolve(useCacheEntry(marker, o.tags, now, o.revalidate, o.expire)));
              uc.set(key, { marker, tags: o.tags, timestamp: now, revalidate: o.revalidate, expire: o.expire });
              break;
            }
            case 'ucGet': {
              const key = ucKeys[o.key]!;
              const soft = softTagSets[o.soft]!;
              const handler = instances[o.inst]!.uc;
              await handler.refreshTags();
              const entry = await handler.get(key, soft);
              const actual = entry ? { state: 'hit', marker: await readStream(entry.value), revalidate: entry.revalidate } : { state: 'miss' };
              expect(actual).toEqual(uc.get(key, soft, now));
              break;
            }
            case 'ucExpiration': {
              const handler = instances[o.inst]!.uc;
              await handler.refreshTags();
              const soft = softTagSets[o.soft]!;
              expect(await handler.getExpiration(soft)).toBe(tagOracle.expiration(soft));
              break;
            }
            case 'invalidate': {
              const durations = o.profile === 'immediate' ? undefined : o.profile === 'no-expire' ? {} : { expire: o.profile };
              const instance = instances[o.inst]!;
              // What Next.js `revalidateTags` does: both handler kinds, same tick.
              await Promise.all([instance.isr.revalidateTag(o.tags, durations), instance.uc.updateTags(o.tags, durations)]);
              tagOracle.update(o.tags, durations, now);
              break;
            }
            case 'advance':
              clock.advance(o.ms);
              break;
          }
        }
      }),
      { numRuns: Number(process.env.MODEL_RUNS ?? 60) },
    );
  });
});
