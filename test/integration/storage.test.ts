import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIncrementalCacheHandler } from '../../src/incremental';
import { TagStore } from '../../src/tag-store';
import { createUseCacheHandler } from '../../src/use-cache';
import { Clock, createInstance, fetchValue, newClient, pageValue, readStream, streamOf, uniquePrefix, useCacheEntry } from '../support/handlers';

let redis: Redis;
beforeAll(async () => {
  redis = newClient();
  await new Promise<void>((resolve) => (redis.status === 'ready' ? resolve() : redis.once('ready', () => resolve())));
});
afterAll(() => redis.disconnect());

/** Counts the commands a client sends (an ioredis command = one Redis command). */
function countCommands(client: Redis) {
  const names: string[] = [];
  const original = client.sendCommand.bind(client);
  client.sendCommand = ((command: { name: string }, stream?: unknown) => {
    names.push(command.name);
    return original(command as never, stream as never);
  }) as typeof client.sendCommand;
  return { names, reset: () => (names.length = 0), restore: () => (client.sendCommand = original) };
}

describe('TTL of entries (parity with @neshca lifespan)', () => {
  it('pages expire after revalidate (or defaultStaleAge) seconds', async () => {
    const prefix = uniquePrefix('ttl-page');
    const { isr } = createInstance(redis, prefix, new Clock(Date.now()), { isr: { defaultStaleAge: 600 } });
    await isr.set('/route-cache/app_page/h/a', pageValue('A', []), { cacheControl: { revalidate: 60, expire: 31_536_000 } });
    await isr.set('/route-cache/app_page/h/b', pageValue('B', []), { cacheControl: { revalidate: false, expire: 31_536_000 } });
    const a = await redis.pttl(`${prefix}/route-cache/app_page/h/a`);
    const b = await redis.pttl(`${prefix}/route-cache/app_page/h/b`);
    expect(a).toBeGreaterThan(58_000);
    expect(a).toBeLessThanOrEqual(61_000);
    expect(b).toBeGreaterThan(598_000);
    expect(b).toBeLessThanOrEqual(601_000);
  });

  it('fetch entries are kept one extra year to be served stale after revalidateTag', async () => {
    const prefix = uniquePrefix('ttl-fetch');
    const { isr } = createInstance(redis, prefix, new Clock(Date.now()), { isr: { maxTtlSeconds: 10 * 31_536_000 } });
    await isr.set('f', fetchValue('F', 60), { fetchCache: true, tags: [], revalidate: 60 });
    expect(await redis.pttl(`${prefix}f`)).toBeGreaterThan((60 + 31_536_000 - 5) * 1000);
    // Default maxTtlSeconds (one year) caps it.
    const capped = createInstance(redis, prefix, new Clock(Date.now()));
    await capped.isr.set('g', fetchValue('G', 60), { fetchCache: true, tags: [], revalidate: 60 });
    expect(await redis.pttl(`${prefix}g`)).toBeLessThanOrEqual(31_536_000_000);
  });

  it('every TTL is capped by maxTtlSeconds', async () => {
    const prefix = uniquePrefix('ttl-cap');
    const { isr, uc } = createInstance(redis, prefix, new Clock(Date.now()), { isr: { maxTtlSeconds: 120 }, uc: { maxTtlSeconds: 120 } });
    await isr.set('f', fetchValue('F', 60), { fetchCache: true, tags: [], revalidate: 60 });
    await uc.set('u', Promise.resolve(useCacheEntry('U', [], Date.now(), 900, 31_536_000)));
    expect(await redis.pttl(`${prefix}f`)).toBeLessThanOrEqual(120_000);
    expect(await redis.pttl(`${prefix}uc:u`)).toBeLessThanOrEqual(120_000);
  });

  it('use cache entries live until timestamp + expire', async () => {
    const prefix = uniquePrefix('ttl-uc');
    const now = Date.now();
    const { uc } = createInstance(redis, prefix, new Clock(now));
    await uc.set('u', Promise.resolve(useCacheEntry('U', [], now - 10_000, 60, 300)));
    const ttl = await redis.pttl(`${prefix}uc:u`);
    expect(ttl).toBeGreaterThan(288_000);
    expect(ttl).toBeLessThanOrEqual(290_000);
  });

  // Redis rejects a non-integer `PX`; the default clock (`performance`) is fractional.
  it('writes an integer TTL to Redis when the clock is fractional', async () => {
    const prefix = uniquePrefix('ttl-fraction');
    const now = Date.now() + 0.25;
    const { isr, uc } = createInstance(redis, prefix, new Clock(now));
    await isr.set('/route-cache/app_page/h/p', pageValue('P', []), { cacheControl: { revalidate: 60, expire: 31_536_000 } });
    await isr.set('f', fetchValue('F', 60), { fetchCache: true, tags: [], revalidate: 60 });
    await uc.set('u', Promise.resolve(useCacheEntry('U', [], now - 0.5, 60, 300)));
    const Default = createIncrementalCacheHandler({ redis, keyPrefix: prefix, logger: false });
    await new Default({}).set('d', fetchValue('D', 60), { fetchCache: true, tags: [], revalidate: 60 });
    for (const key of ['/route-cache/app_page/h/p', 'f', 'uc:u', 'd']) {
      const ttl = await redis.pttl(`${prefix}${key}`);
      expect(ttl, key).toBeGreaterThan(0);
    }
    expect(await redis.pttl(`${prefix}/route-cache/app_page/h/p`)).toBeLessThanOrEqual(61_000);
    expect(await redis.pttl(`${prefix}uc:u`)).toBeLessThanOrEqual(300_000);
  });

  it('tag records have a TTL and old tags are garbage collected', async () => {
    const prefix = uniquePrefix('tag-gc');
    const store = new TagStore({ client: redis, keyPrefix: prefix, timeoutMs: 1000, retentionMs: 300, syncIntervalMs: 0, log: () => {} });
    await store.update(['old'], undefined, Date.now());
    await new Promise((r) => setTimeout(r, 400));
    await store.update(['new'], { expire: 0 }, Date.now());
    const keys = await redis.keys(`${prefix}tags:*`);
    expect(keys).toHaveLength(3);
    for (const key of keys) {
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(300);
    }
    const expiredKey = keys.find((k) => k.endsWith(':expired'))!;
    expect(await redis.hkeys(expiredKey)).toEqual(['new']);
    expect(await redis.zrange(keys.find((k) => k.endsWith(':log'))!, 0, -1)).toEqual(['new']);
  });
});

describe('round trips', () => {
  it('invalidations of the same tick (cacheHandler + cacheHandlers) cost one command', async () => {
    const client = newClient();
    await new Promise<void>((resolve) => client.once('ready', () => resolve()));
    const { isr, uc } = createInstance(client, uniquePrefix('batch'), new Clock());
    const counter = countCommands(client);
    await Promise.all([isr.revalidateTag(['a', 'b'], { expire: 0 }), uc.updateTags(['a', 'b'], { expire: 0 }), uc.updateTags(['c'])]);
    expect(counter.names.filter((n) => n === 'evalsha' || n === 'eval')).toHaveLength(1);
    counter.restore();
    client.disconnect();
  });

  it('a cache read is one GET plus at most one shared tag pull', async () => {
    const client = newClient();
    await new Promise<void>((resolve) => client.once('ready', () => resolve()));
    const { isr, uc } = createInstance(client, uniquePrefix('reads'), new Clock());
    await isr.set('f', fetchValue('F', 60), { fetchCache: true, tags: ['t'], revalidate: 60 });
    await isr.get('f', { kind: 'FETCH', tags: ['t'] }); // loads the Lua script (NOSCRIPT → EVAL once per Redis)
    const counter = countCommands(client);
    await Promise.all([1, 2, 3, 4, 5].map(() => isr.get('f', { kind: 'FETCH', tags: ['t'] })));
    expect(counter.names.filter((n) => n === 'get')).toHaveLength(5);
    expect(counter.names.filter((n) => n === 'evalsha' || n === 'eval')).toHaveLength(1);
    counter.reset();
    await uc.refreshTags();
    await uc.get('missing', []);
    expect(counter.names).toEqual(['evalsha', 'get']);
    counter.restore();
    client.disconnect();
  });
});

describe('use cache write semantics', () => {
  it('a concurrent duplicate set in the same process is dropped', async () => {
    const prefix = uniquePrefix('dedup');
    const { uc } = createInstance(redis, prefix, new Clock());
    let releaseFirst!: () => void;
    const slow = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('first'));
        releaseFirst = () => c.close();
      },
    });
    let secondCancelled = false;
    const second = new ReadableStream<Uint8Array>({ cancel: () => void (secondCancelled = true) });
    const now = Date.now();
    const p1 = uc.set('k', Promise.resolve({ ...useCacheEntry('', [], now), value: slow }));
    const p2 = uc.set('k', Promise.resolve({ ...useCacheEntry('', [], now), value: second }));
    releaseFirst();
    await Promise.all([p1, p2]);
    expect(secondCancelled).toBe(true);
    const hit = await uc.get('k', []);
    expect(hit && (await readStream(hit.value))).toBe('first');
  });

  it('expire 0 and errored streams are never stored', async () => {
    const prefix = uniquePrefix('nostore');
    const { uc } = createInstance(redis, prefix, new Clock());
    await uc.set('zero', Promise.resolve(useCacheEntry('Z', [], Date.now(), 0, 0)));
    const broken = new ReadableStream<Uint8Array>({ start: (c) => c.error(new Error('render failed')) });
    await uc.set('broken', Promise.resolve({ ...useCacheEntry('', [], Date.now()), value: broken }));
    await uc.set('rejected', Promise.reject(new Error('render failed')));
    expect(await redis.keys(`${prefix}*`)).toEqual([]);
  });

  it('a get waits for a pending set of the same key (no stampede inside one process)', async () => {
    const prefix = uniquePrefix('pending');
    const { uc } = createInstance(redis, prefix, new Clock());
    const set = uc.set('k', new Promise((r) => setTimeout(() => r(useCacheEntry('late', [], Date.now())), 50)));
    const hit = await uc.get('k', []);
    await set;
    expect(hit && (await readStream(hit.value))).toBe('late');
  });
});

describe('payload fidelity', () => {
  it('APP_PAGE round-trips Buffers, Map segmentData, headers and cacheControl', async () => {
    const prefix = uniquePrefix('page');
    const a = createInstance(redis, prefix, new Clock());
    const b = createInstance(newClient(), prefix, new Clock());
    const value = pageValue('<html>é</html>', ['product']);
    await a.isr.set('/route-cache/app_page/h/p', value, { cacheControl: { revalidate: 60, expire: 3600 } });
    const got = await b.isr.get('/route-cache/app_page/h/p', { kind: 'APP_PAGE' });
    expect(got?.value).toEqual(value);
    expect((got as { cacheControl?: unknown }).cacheControl).toEqual({ revalidate: 60, expire: 3600 });
    expect(got?.tags).toEqual(['product']);
    b.client.disconnect();
  });

  it('compression is transparent and only used when it pays', async () => {
    const prefix = uniquePrefix('gzip');
    const { isr } = createInstance(redis, prefix, new Clock(), { isr: { compression: 'gzip' } });
    const big = 'x'.repeat(50_000);
    await isr.set('f', fetchValue(big, 60), { fetchCache: true, tags: [], revalidate: 60 });
    expect(await redis.strlen(`${prefix}f`)).toBeLessThan(2_000);
    const got = await isr.get('f', { kind: 'FETCH', tags: [] });
    expect((got?.value as unknown as { data: { body: string } }).data.body).toBe(big);
  });
});

describe('configuration', () => {
  it('assets are never cached (legacy skip list)', async () => {
    const prefix = uniquePrefix('assets');
    const { isr } = createInstance(redis, prefix, new Clock());
    for (const key of ['/_next/static/chunk.js', '/images/logo.png', '/statics/a.css']) {
      await isr.set(key, pageValue('A', []), { cacheControl: { revalidate: 60, expire: 3600 } });
      expect(await isr.get(key, { kind: 'APP_PAGE' })).toBeNull();
    }
    expect(await redis.keys(`${prefix}*`)).toEqual([]);
  });

  it('buildIdNamespace isolates deployments while tags stay shared', async () => {
    const prefix = uniquePrefix('build');
    const make = (id: string) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'nrch-'));
      mkdirSync(path.join(dir, 'server'));
      writeFileSync(path.join(dir, 'BUILD_ID'), id);
      const Handler = createIncrementalCacheHandler({ redis, keyPrefix: prefix, buildIdNamespace: true, logger: false });
      return new Handler({ serverDistDir: path.join(dir, 'server') });
    };
    const v1 = make('b1');
    const v2 = make('b2');
    await v1.set('f', fetchValue('one', 60), { fetchCache: true, tags: ['t'], revalidate: 60 });
    expect(await redis.exists(`${prefix}b1:f`)).toBe(1);
    expect(await v2.get('f', { kind: 'FETCH', tags: ['t'] })).toBeNull();
    expect(await v1.get('f', { kind: 'FETCH', tags: ['t'] })).not.toBeNull();
  });

  it('next build runs without Redis unless enableDuringBuild', async () => {
    const previous = process.env.NEXT_PHASE;
    process.env.NEXT_PHASE = 'phase-production-build';
    try {
      const prefix = uniquePrefix('build-phase');
      const uc = createUseCacheHandler({ redis, keyPrefix: prefix, logger: false });
      await uc.set('k', Promise.resolve({ ...useCacheEntry('', [], Date.now()), value: streamOf('B') }));
      expect(await redis.keys(`${prefix}*`)).toEqual([]);
      const ucOn = createUseCacheHandler({ redis, keyPrefix: prefix, logger: false, enableDuringBuild: true });
      await ucOn.set('k', Promise.resolve(useCacheEntry('B', [], Date.now())));
      expect(await redis.keys(`${prefix}*`)).toEqual([`${prefix}uc:k`]);
    } finally {
      if (previous === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = previous;
    }
  });
});
