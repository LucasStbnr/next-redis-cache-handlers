import { Redis } from 'ioredis';
import { inject } from 'vitest';
import type { RedisClient } from '../../src/client';
import { createIncrementalCacheHandler, type IncrementalCacheHandlerOptions } from '../../src/incremental';
import { createUseCacheHandler, type UseCacheHandlerOptions } from '../../src/use-cache';
import type { RedisIncrementalCache } from '../../src/incremental';
import type { UseCacheHandler } from '../../src/types';

let counter = 0;
/** Unique key prefix per scenario so tests sharing one Redis never interact. */
export function uniquePrefix(name: string) {
  return `t:${name}:${process.pid}:${Date.now().toString(36)}:${counter++}:`;
}

export function newClient(url = inject('redisUrl')): Redis {
  const client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0, lazyConnect: true, enableAutoPipelining: true });
  client.on('error', () => {});
  client.connect().catch(() => {});
  return client;
}

export class Clock {
  constructor(public value = Date.now()) {}
  now = () => this.value;
  advance(ms: number) {
    this.value += ms;
  }
}

export interface Instance {
  client: RedisClient;
  isr: RedisIncrementalCache;
  uc: UseCacheHandler;
}

/** One "Next.js server": a cacheHandler + a cacheHandlers entry sharing a client. */
export function createInstance(
  client: RedisClient,
  keyPrefix: string,
  clock: Clock,
  extra: { isr?: IncrementalCacheHandlerOptions; uc?: UseCacheHandlerOptions } = {},
): Instance {
  const Handler = createIncrementalCacheHandler({ redis: client, keyPrefix, now: clock.now, logger: false, ...extra.isr });
  return {
    client,
    isr: new Handler({}),
    uc: createUseCacheHandler({ redis: client, keyPrefix, now: clock.now, logger: false, ...extra.uc }),
  };
}

export function fetchValue(marker: string, revalidate: number | false) {
  return { kind: 'FETCH' as const, data: { headers: {}, body: marker, status: 200, url: 'https://api.test/x' }, revalidate };
}

export function pageValue(marker: string, tags: string[]) {
  return {
    kind: 'APP_PAGE' as const,
    html: marker,
    rscData: Buffer.from(`rsc:${marker}`),
    headers: { 'x-next-cache-tags': tags.join(',') },
    status: 200,
    postponed: undefined,
    segmentData: new Map([['/_tree', Buffer.from(`tree:${marker}`)]]),
  };
}

export function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
}

export async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  return Buffer.from(await new Response(stream).arrayBuffer()).toString();
}

export function useCacheEntry(marker: string, tags: string[], timestamp: number, revalidate = 900, expire = 3600) {
  return { value: streamOf(marker), tags, stale: 300, timestamp, revalidate, expire };
}
