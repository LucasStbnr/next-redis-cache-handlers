import { afterEach, describe, expect, inject, it } from 'vitest';
import { createRedisClient } from '../../src/client';
import { createIncrementalCacheHandler } from '../../src/incremental';
import { createUseCacheHandler } from '../../src/use-cache';
import { FaultProxy } from '../support/proxy';
import { Clock, createInstance, fetchValue, newClient, readStream, uniquePrefix, useCacheEntry } from '../support/handlers';

const TIMEOUT = 150;
/** A request must never wait much longer than `timeoutMs` because of Redis. */
const BUDGET = TIMEOUT * 3;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await fn();
  return [result, performance.now() - start];
}

async function setupProxied(name: string) {
  const proxy = await FaultProxy.start(inject('redisUrl'));
  const client = newClient(proxy.url);
  await new Promise<void>((resolve) => (client.status === 'ready' ? resolve() : client.once('ready', () => resolve())));
  cleanup.push(() => proxy.close(), () => client.disconnect());
  const prefix = uniquePrefix(name);
  const clock = new Clock();
  const instance = createInstance(client, prefix, clock, { isr: { timeoutMs: TIMEOUT }, uc: { timeoutMs: TIMEOUT } });
  return { proxy, client, prefix, clock, instance };
}

async function eventually(assertion: () => Promise<void>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

describe('Redis down (connection refused)', () => {
  it('cacheHandler answers fast from the local LRU fallback; use cache answers miss fast', async () => {
    const { proxy, instance, clock } = await setupProxied('down');
    await instance.isr.set('fetch-a', fetchValue('A', 60), { fetchCache: true, tags: ['t'], revalidate: 60 });
    await instance.uc.set('uc-a', Promise.resolve(useCacheEntry('A', ['t'], clock.now())));
    proxy.down();
    await new Promise((r) => setTimeout(r, 50));

    const [isr, isrMs] = await timed(() => instance.isr.get('fetch-a', { kind: 'FETCH', tags: ['t'] }));
    expect((isr?.value as { data: { body: string } } | undefined)?.data.body).toBe('A');
    expect(isrMs).toBeLessThan(BUDGET);

    const [uc, ucMs] = await timed(() => instance.uc.get('uc-a', []));
    expect(uc).toBeUndefined();
    expect(ucMs).toBeLessThan(BUDGET);

    const [, setMs] = await timed(() => instance.isr.set('fetch-b', fetchValue('B', 60), { fetchCache: true, tags: [], revalidate: 60 }));
    expect(setMs).toBeLessThan(BUDGET);
    const [, ucSetMs] = await timed(() => instance.uc.set('uc-b', Promise.resolve(useCacheEntry('B', [], clock.now()))));
    expect(ucSetMs).toBeLessThan(BUDGET);
    const [, refreshMs] = await timed(() => instance.uc.refreshTags());
    expect(refreshMs).toBeLessThan(BUDGET);
  });
});

describe('network partition (Redis accepts but never answers)', () => {
  it('every operation is bounded by timeoutMs', async () => {
    const { proxy, instance, clock } = await setupProxied('blackhole');
    await instance.isr.set('fetch-a', fetchValue('A', 60), { fetchCache: true, tags: [], revalidate: 60 });
    proxy.blackhole();

    const [isr, isrMs] = await timed(() => instance.isr.get('fetch-a', { kind: 'FETCH', tags: [] }));
    expect((isr?.value as { data: { body: string } } | undefined)?.data.body).toBe('A');
    expect(isrMs).toBeGreaterThanOrEqual(TIMEOUT - 20);
    expect(isrMs).toBeLessThan(BUDGET);

    const [uc, ucMs] = await timed(() => instance.uc.get('uc-missing', []));
    expect(uc).toBeUndefined();
    expect(ucMs).toBeLessThan(BUDGET);

    const [, setMs] = await timed(() => instance.uc.set('uc-x', Promise.resolve(useCacheEntry('X', [], clock.now()))));
    expect(setMs).toBeLessThan(BUDGET);
  });
});

describe('Redis unavailable from the start', () => {
  it('first requests do not hang on the initial connection', async () => {
    const proxy = await FaultProxy.start(inject('redisUrl'));
    proxy.down();
    const client = newClient(proxy.url);
    cleanup.push(() => proxy.close(), () => client.disconnect());
    const Handler = createIncrementalCacheHandler({ redis: client, keyPrefix: uniquePrefix('cold'), timeoutMs: TIMEOUT, logger: false });
    const uc = createUseCacheHandler({ redis: client, keyPrefix: uniquePrefix('cold'), timeoutMs: TIMEOUT, logger: false });

    const [miss, ms] = await timed(() => new Handler({}).get('/route-cache/app_page/x/home', { kind: 'APP_PAGE' }));
    expect(miss).toBeNull();
    expect(ms).toBeLessThan(BUDGET);
    const [ucMiss, ucMs] = await timed(() => uc.get('k', []));
    expect(ucMiss).toBeUndefined();
    expect(ucMs).toBeLessThan(BUDGET);
  });

  it('unreachable Sentinels fail fast (enableOfflineQueue: false)', async () => {
    const client = createRedisClient({ sentinels: [{ host: '127.0.0.1', port: 1 }, { host: '127.0.0.1', port: 2 }], sentinelMasterName: 'mymaster' });
    cleanup.push(() => client.disconnect());
    const uc = createUseCacheHandler({ redis: client, keyPrefix: uniquePrefix('sentinel'), timeoutMs: TIMEOUT, logger: false });
    const Handler = createIncrementalCacheHandler({ redis: client, keyPrefix: uniquePrefix('sentinel'), timeoutMs: TIMEOUT, logger: false });
    for (let i = 0; i < 3; i++) {
      const [result, ms] = await timed(() => uc.get('k', []));
      expect(result).toBeUndefined();
      expect(ms).toBeLessThan(BUDGET);
      const [page, pageMs] = await timed(() => new Handler({}).get('/route-cache/app_page/x/home', { kind: 'APP_PAGE' }));
      expect(page).toBeNull();
      expect(pageMs).toBeLessThan(BUDGET);
    }
  });
});

describe('invalidation during an outage', () => {
  it('is rejected, applied locally at once, then replayed to Redis and seen by other instances', async () => {
    const { proxy, instance, prefix, clock } = await setupProxied('replay');
    const other = createInstance(newClient(), prefix, clock, { isr: { timeoutMs: TIMEOUT }, uc: { timeoutMs: TIMEOUT } });
    cleanup.push(() => other.client.disconnect());

    clock.advance(1);
    await other.isr.set('fetch-a', fetchValue('A', 60), { fetchCache: true, tags: ['product'], revalidate: 60 });
    await other.uc.set('uc-a', Promise.resolve(useCacheEntry('A', ['product'], clock.now())));
    clock.advance(1);

    proxy.down();
    await new Promise((r) => setTimeout(r, 50));
    await expect(instance.isr.revalidateTag(['product'])).rejects.toThrow();
    await expect(instance.uc.updateTags(['product'])).rejects.toThrow();

    // Read-your-writes on the instance that invalidated.
    expect(await instance.isr.get('fetch-a', { kind: 'FETCH', tags: ['product'] })).toBeNull();

    // Before recovery the other instance cannot know.
    await other.uc.refreshTags();
    const before = await other.uc.get('uc-a', []);
    expect(before && (await readStream(before.value))).toBe('A');

    proxy.up();
    await eventually(async () => {
      await other.uc.refreshTags();
      expect(await other.uc.get('uc-a', [])).toBeUndefined();
    });
    expect(await other.isr.get('fetch-a', { kind: 'FETCH', tags: ['product'] })).toBeNull();
  });
});
