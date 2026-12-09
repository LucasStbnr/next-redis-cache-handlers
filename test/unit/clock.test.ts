import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIncrementalCacheHandler, createUseCacheHandler } from '../../src';
import type { RedisClient } from '../../src/client';
import { createThrottledLogger } from '../../src/helpers';

/**
 * With `cacheComponents`, Next.js replaces `Date` so that reading the current time
 * inside a prerender aborts it ("unstable value `Date.now()` while prerendering").
 * The handlers run inside the prerender, so they must never read the clock through
 * `Date`, including on the Redis error path (throttled logger).
 */
const RealDate = Date;
const reads: string[] = [];

function guardDate() {
  const Guarded = function (this: unknown, ...args: unknown[]) {
    if (!new.target) reads.push('Date()');
    else if (args.length === 0) reads.push('new Date()');
    return Reflect.construct(RealDate, args, new.target ?? RealDate);
  } as unknown as DateConstructor;
  Object.setPrototypeOf(Guarded, RealDate);
  Object.defineProperty(Guarded, 'prototype', { value: RealDate.prototype });
  Guarded.now = () => {
    reads.push('Date.now()');
    return RealDate.now();
  };
  globalThis.Date = Guarded;
}

// Redis is down: every operation takes the error path and logs.
const downClient = { status: 'end', defineCommand() {}, on() {} } as unknown as RedisClient;
const logger = { warn: vi.fn(), error: vi.fn() };

describe('clock', () => {
  beforeEach(() => {
    reads.length = 0;
    logger.warn.mockClear();
    guardDate();
  });
  afterEach(() => {
    globalThis.Date = RealDate;
  });

  it('handlers never read the time through Date, even when Redis is down', async () => {
    const options = { redis: downClient, logger, onTagUpdateError: 'ignore' as const };
    const incremental = new (createIncrementalCacheHandler(options))({});
    await incremental.get('key', { kind: 'FETCH', tags: ['t'], softTags: [] } as never);
    await incremental.set('key', { kind: 'FETCH', data: { headers: {}, body: '', url: '' }, revalidate: 60 } as never, { tags: ['t'] } as never);
    await incremental.revalidateTag(['t']);

    const useCache = createUseCacheHandler({ ...options, fallback: 'memory' });
    await useCache.refreshTags();
    await useCache.get('key', ['t']);
    await useCache.set('key', Promise.resolve({ value: new ReadableStream({ start: (c) => c.close() }), tags: ['t'], stale: 0, timestamp: 0, expire: 60, revalidate: 60 }));
    await useCache.getExpiration(['t']);
    await useCache.updateTags(['t']);

    expect(logger.warn).toHaveBeenCalled();
    expect(reads).toEqual([]);
  });

  it('uses the configured clock for timestamps and log throttling', async () => {
    let time = 1_000_000;
    const now = vi.fn(() => time);
    const log = createThrottledLogger(logger, now, 1000);
    log('k', 'first');
    log('k', 'throttled');
    time += 1000;
    log('k', 'second');
    expect(logger.warn.mock.calls.map((c) => c[0])).toEqual(['[next-redis-cache-handlers] first', '[next-redis-cache-handlers] second']);

    const useCache = createUseCacheHandler({ redis: downClient, logger: false, now, onTagUpdateError: 'ignore' });
    await useCache.updateTags(['clocked']);
    expect(await useCache.getExpiration(['clocked'])).toBe(time);
    expect(reads).toEqual([]);
  });
});
