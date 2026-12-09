import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import fc from 'fast-check';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createIncrementalCacheHandler } from '../../src/incremental';
import { fetchValue, newClient, pageValue, uniquePrefix } from '../support/handlers';

/**
 * Differential test against a legacy `cacheHandler` built on
 * `@neshca/cache-handler` 1.9.x (Redis handler with implicit-tag timestamps
 * and explicit-tag versions, `local-lru` fallback, `ttl.defaultStaleAge`).
 *
 *   PARITY_REFERENCE_HANDLER=/path/to/app/cache-handler.cjs npm test
 *
 * The reference module is evaluated in a fresh VM context per instance, with
 * `require` resolved from its own directory. A relative `require` of a module
 * named `redis-client` receives `{ KEY_PREFIX, getRedisClient }`, so the
 * reference talks to the test Redis under a unique prefix.
 *
 * Random histories are replayed on 2 reference instances and on 2 instances
 * of this library (each pair shares one Redis, like 2 pods), with the same
 * clock. After each read, both results are interpreted the way Next.js'
 * IncrementalCache does (miss / fresh / stale + payload) and must be equal.
 * Skipped when PARITY_REFERENCE_HANDLER is not set (CI has no reference).
 */
const refHandler = process.env.PARITY_REFERENCE_HANDLER;
const DEFAULT_STALE_AGE = Number(process.env.PARITY_DEFAULT_STALE_AGE ?? 600);

const PROFILE_MAX = { expire: 31_536_000 };

interface Handler {
  get(key: string, ctx: Record<string, unknown>): Promise<unknown>;
  set(key: string, value: unknown, ctx: Record<string, unknown>): Promise<void>;
  revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void>;
}

/** Loads a fresh copy of the reference handler (= a new Node.js process). */
function loadReference(client: Redis, keyPrefix: string): Handler {
  const requireRef = createRequire(refHandler!);
  // CacheHandler from @neshca keeps static state: drop it to get a new "process".
  for (const id of Object.keys(requireRef.cache)) {
    if (id.includes(`${path.sep}cache-handler${path.sep}dist${path.sep}`)) delete requireRef.cache[id];
  }
  const source = readFileSync(refHandler!, 'utf8');
  const module = { exports: {} as unknown };
  const isRedisClient = (name: string) => name.startsWith('.') && /(^|\/)redis-client(\.[cm]?js)?$/.test(name);
  vm.runInNewContext(source, {
    require: (name: string) => (isRedisClient(name) ? { KEY_PREFIX: keyPrefix, getRedisClient: () => client } : requireRef(name)),
    module,
    exports: module.exports,
    process,
    console: { ...console, error: () => {}, log: () => {} },
    Date: globalThis.Date,
    Buffer,
  });
  const CacheHandler = module.exports as new (ctx: unknown) => Handler;
  return new CacheHandler({ serverDistDir: path.join(path.dirname(refHandler!), '.next-parity-missing', 'server'), dev: false });
}

function loadOurs(client: Redis, keyPrefix: string): Handler {
  // Same configuration as the reference: prefix, ttl.defaultStaleAge, LRU fallback, asset filter.
  const Handler = createIncrementalCacheHandler({ redis: client, keyPrefix, defaultStaleAge: DEFAULT_STALE_AGE, logger: false });
  return new Handler({}) as unknown as Handler;
}

type Outcome = { state: 'miss' } | { state: 'fresh' | 'stale'; body: string; tags?: string[] };

/** Next.js 16.5 IncrementalCache.get, reduced to what a user can observe. */
function interpret(result: unknown, now: number, pageRevalidate: number | false | undefined): Outcome {
  const r = result as { lastModified: number; value: { kind: string; revalidate?: number; data?: { body: string }; html?: string } | null } | null;
  if (!r?.value) return { state: 'miss' };
  if (r.value.kind === 'FETCH') {
    const age = (now - (r.lastModified || 0)) / 1000;
    return { state: age > (r.value.revalidate as number) ? 'stale' : 'fresh', body: r.value.data!.body };
  }
  const stale = typeof pageRevalidate === 'number' && r.lastModified + pageRevalidate * 1000 < now;
  return { state: stale ? 'stale' : 'fresh', body: String(r.value.html) };
}

const keys = ['fetch-1', 'fetch-2', '/route-cache/app_page/h/products', '/route-cache/app_page/h/home', '/_next/static/chunks/main.js', '/images/logo.png'];
const explicitTags = ['product', 'catalog'];
const implicitTags = ['_N_T_/products', '_N_T_/layout'];
const softTagSets = [[], ['_N_T_/products'], ['_N_T_/layout', '_N_T_/products']];

type Op =
  | { type: 'set'; inst: number; key: number; tags: string[]; revalidate: number | false }
  | { type: 'get'; inst: number; key: number; soft: number }
  | { type: 'revalidateTag'; inst: number; tag: string }
  | { type: 'revalidatePath'; inst: number; tag: string }
  | { type: 'advance'; ms: number };

const inst = fc.integer({ min: 0, max: 1 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    type: fc.constant('set' as const),
    inst,
    key: fc.integer({ min: 0, max: keys.length - 1 }),
    tags: fc.subarray([...explicitTags, ...implicitTags], { maxLength: 3 }),
    revalidate: fc.constantFrom<number | false>(false, 1, 60, 3600),
  }),
  fc.record({ type: fc.constant('get' as const), inst, key: fc.integer({ min: 0, max: keys.length - 1 }), soft: fc.integer({ min: 0, max: softTagSets.length - 1 }) }),
  // revalidateTag(tag, 'max'): the Next 16 stale-while-revalidate form.
  fc.record({ type: fc.constant('revalidateTag' as const), inst, tag: fc.constantFrom(...explicitTags) }),
  // revalidatePath(path): implicit tag, immediate expiration.
  fc.record({ type: fc.constant('revalidatePath' as const), inst, tag: fc.constantFrom(...implicitTags) }),
  fc.record({ type: fc.constant('advance' as const), ms: fc.constantFrom(500, 2_000, 61_000, 601_000, 3_601_000) }),
);

describe.skipIf(!refHandler)('parity with a legacy @neshca/cache-handler 1.9 handler', () => {
  let clients: Redis[];
  beforeAll(async () => {
    clients = Array.from({ length: 4 }, () => newClient());
    await Promise.all(clients.map((c) => new Promise<void>((resolve) => (c.status === 'ready' ? resolve() : c.once('ready', () => resolve())))));
  });
  afterAll(() => clients.forEach((c) => c.disconnect()));
  afterEach(() => vi.useRealTimers());

  it('random histories: same observable cache behaviour on 2 instances', async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 30 }), async (ops) => {
        // Never behind the Redis clock: the reference uses absolute EXPIREAT.
        let now = Date.now() + run * 10_000_000;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        const refPrefix = uniquePrefix(`ref${run}`);
        const oursPrefix = uniquePrefix(`ours${run++}`);
        const ref = [loadReference(clients[0]!, refPrefix), loadReference(clients[1]!, refPrefix)];
        const ours = [loadOurs(clients[2]!, oursPrefix), loadOurs(clients[3]!, oursPrefix)];
        const pageRevalidate = new Map<string, number | false>();
        let seq = 0;
        try {
          for (const o of ops) {
            now += 1 + (seq % 3);
            vi.setSystemTime(now);
            const marker = `v${seq++}`;
            switch (o.type) {
              case 'set': {
                const key = keys[o.key]!;
                const isFetch = key.startsWith('fetch');
                for (const handler of [ref[o.inst]!, ours[o.inst]!]) {
                  if (isFetch) {
                    // patch-fetch stores `false` as CACHE_ONE_YEAR_SECONDS.
                    const revalidate = o.revalidate === false ? 31_536_000 : o.revalidate;
                    await handler.set(key, fetchValue(marker, revalidate), { fetchCache: true, tags: o.tags, revalidate });
                  } else {
                    await handler.set(key, pageValue(marker, o.tags), { cacheControl: { revalidate: o.revalidate, expire: 31_536_000 } });
                  }
                }
                if (!isFetch) pageRevalidate.set(key, o.revalidate);
                break;
              }
              case 'get': {
                const key = keys[o.key]!;
                const ctx = key.startsWith('fetch')
                  ? { kind: 'FETCH', fetchCache: true, tags: [], softTags: softTagSets[o.soft] }
                  : { kind: 'APP_PAGE', softTags: softTagSets[o.soft] };
                const expected = interpret(await ref[o.inst]!.get(key, ctx), now, pageRevalidate.get(key));
                const actual = interpret(await ours[o.inst]!.get(key, ctx), now, pageRevalidate.get(key));
                expect(actual, `${o.inst}:${key}`).toEqual(expected);
                break;
              }
              case 'revalidateTag':
                await ref[o.inst]!.revalidateTag([o.tag], PROFILE_MAX);
                await ours[o.inst]!.revalidateTag([o.tag], PROFILE_MAX);
                break;
              case 'revalidatePath':
                await ref[o.inst]!.revalidateTag([o.tag]);
                await ours[o.inst]!.revalidateTag([o.tag]);
                break;
              case 'advance':
                now += o.ms;
                vi.setSystemTime(now);
                break;
            }
          }
        } finally {
          vi.useRealTimers();
        }
      }),
      { numRuns: Number(process.env.PARITY_RUNS ?? 80) },
    );
  });

  it('documented divergence: updateTag / revalidateTag(tag) without profile on a fetch entry', async () => {
    const ref = loadReference(clients[0]!, uniquePrefix('div-ref'));
    const ours = loadOurs(clients[2]!, uniquePrefix('div-ours'));
    for (const handler of [ref, ours]) {
      await handler.set('f', fetchValue('F', 60), { fetchCache: true, tags: ['product'], revalidate: 60 });
    }
    await new Promise((r) => setTimeout(r, 5));
    await ref.revalidateTag(['product']);
    await ours.revalidateTag(['product']);
    const ctx = { kind: 'FETCH', fetchCache: true, tags: [], softTags: [] };
    // the reference ignores the profile: explicit tags are always served stale.
    expect(interpret(await ref.get('f', ctx), Date.now(), undefined)).toMatchObject({ state: 'stale' });
    // Next 16 contract (updateTag = read-your-own-writes): immediate expiration.
    expect(interpret(await ours.get('f', ctx), Date.now(), undefined)).toEqual({ state: 'miss' });
  });
});
