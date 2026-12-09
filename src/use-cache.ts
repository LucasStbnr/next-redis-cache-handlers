import { ensureReady } from './client';
import { decode, encode } from './codec';
import { clampTtlSeconds, promiseWithTimeout, uniqueTags } from './helpers';
import { BufferLru, type LruOptions } from './lru';
import { resolveCommon, type CommonOptions, type ResolvedCommon } from './options';
import type { UseCacheEntry, UseCacheHandler } from './types';

export interface UseCacheHandlerOptions extends CommonOptions {
  /**
   * Behaviour when Redis is unavailable, disabled or during `next build`:
   * - `"none"` (default): cache miss, entries are recomputed;
   * - `"memory"`: an in-process LRU (`memory` options) is written and read.
   */
  fallback?: 'none' | 'memory';
  memory?: LruOptions;
  /** See `IncrementalCacheHandlerOptions.onTagUpdateError`. Default `"throw"`. */
  onTagUpdateError?: 'throw' | 'ignore';
}

interface StoredUseCacheEntry {
  tags: string[];
  stale: number;
  timestamp: number;
  expire: number;
  revalidate: number;
  value: Buffer;
}

function bufferToStream(buffer: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(buffer);
      controller.close();
    },
  });
}

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Creates a handler for `cacheHandlers` in `next.config` (`'use cache'`,
 * `'use cache: remote'`, or any custom `'use cache: <name>'`).
 */
export function createUseCacheHandler(options: UseCacheHandlerOptions = {}): UseCacheHandler {
  let common: ResolvedCommon | undefined;
  const getCommon = () => (common ??= resolveCommon(options));
  const memory = options.fallback === 'memory' ? new BufferLru(options.memory) : undefined;
  const pendingSets = new Map<string, Promise<void>>();

  const redisKey = (key: string) => `${getCommon().entryPrefix}uc:${key}`;

  async function read(key: string, now: number): Promise<Buffer | null | undefined> {
    const { client, timeoutMs, log } = getCommon();
    if (!client) return memory?.get(key, now);
    try {
      await ensureReady(client, timeoutMs);
      return await promiseWithTimeout(client.getBuffer(redisKey(key)), timeoutMs);
    } catch (error) {
      log('uc-get', 'Redis read failed, treating as a cache miss', error);
      return memory?.get(key, now);
    }
  }

  return {
    async get(cacheKey, softTags) {
      const pending = pendingSets.get(cacheKey);
      if (pending) await pending;
      const { now: clock, tags, log } = getCommon();
      const now = clock();
      const data = await read(cacheKey, now);
      if (!data) return undefined;

      let entry: StoredUseCacheEntry;
      try {
        entry = await decode<StoredUseCacheEntry>(data);
      } catch (error) {
        log('uc-decode', 'ignoring an undecodable entry', error);
        return undefined;
      }
      if (now > entry.timestamp + entry.expire * 1000) return undefined;
      const allTags = uniqueTags(entry.tags, softTags);
      if (tags.isExpired(allTags, entry.timestamp, now)) return undefined;
      return {
        tags: entry.tags,
        stale: entry.stale,
        timestamp: entry.timestamp,
        expire: entry.expire,
        revalidate: tags.isStale(allTags, entry.timestamp) ? -1 : entry.revalidate,
        value: bufferToStream(entry.value),
      };
    },

    async set(cacheKey, pendingEntry) {
      if (pendingSets.has(cacheKey)) {
        // The same entry is already being written by this process: drop the duplicate.
        const entry = await pendingEntry.catch(() => undefined);
        await entry?.value.cancel().catch(() => {});
        return;
      }
      let done!: () => void;
      pendingSets.set(cacheKey, new Promise<void>((resolve) => (done = resolve)));
      const { client, timeoutMs, log, now: clock, maxTtlSeconds } = getCommon();
      try {
        const entry: UseCacheEntry = await pendingEntry;
        if (entry.expire === 0) {
          await entry.value.cancel().catch(() => {});
          return;
        }
        // A stream that errors (aborted render) rejects here: the entry is discarded.
        const value = await streamToBuffer(entry.value);
        const ttlMs = entry.timestamp + entry.expire * 1000 - clock();
        if (!(ttlMs > 0)) return;
        const data = await encode(
          {
            tags: entry.tags,
            stale: entry.stale,
            timestamp: entry.timestamp,
            expire: entry.expire,
            revalidate: entry.revalidate,
            value,
          } satisfies StoredUseCacheEntry,
          getCommon(),
        );
        const ttlSeconds = clampTtlSeconds(ttlMs / 1000, maxTtlSeconds);
        memory?.set(cacheKey, data, clock() + ttlSeconds * 1000);
        if (!client) return;
        await ensureReady(client, timeoutMs);
        await promiseWithTimeout(client.set(redisKey(cacheKey), data, 'PX', Math.min(Math.ceil(ttlMs), ttlSeconds * 1000)), timeoutMs);
      } catch (error) {
        log('uc-set', 'could not store a "use cache" entry', error);
      } finally {
        pendingSets.delete(cacheKey);
        done();
      }
    },

    async refreshTags() {
      const { tags, now } = getCommon();
      await tags.sync(now());
    },

    async getExpiration(tags) {
      return getCommon().tags.expiration(tags);
    },

    async updateTags(tags, durations) {
      const list = uniqueTags(tags);
      if (list.length === 0) return;
      const common = getCommon();
      const write = common.tags.update(list, durations, common.now());
      if ((options.onTagUpdateError ?? 'throw') === 'throw') await write;
      else await write.catch(() => {});
    },
  };
}
