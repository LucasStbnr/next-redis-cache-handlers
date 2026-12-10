import { ensureReady } from './client';
import { decode, encode } from './codec';
import {
  isAssetKey,
  MAX_INT32,
  NEXT_CACHE_TAGS_HEADER,
  ONE_YEAR_SECONDS,
  promiseWithTimeout,
  uniqueTags,
} from './helpers';
import { BufferLru, type LruOptions } from './lru';
import { resolveCommon, type CommonOptions, type ResolvedCommon } from './options';
import type {
  CacheControl,
  IncrementalCacheEntry,
  IncrementalCacheValue,
  IncrementalGetContext,
  IncrementalSetContext,
  LifespanParameters,
  NextCacheHandlerContext,
} from './types';

export interface IncrementalCacheHandlerOptions extends CommonOptions {
  /**
   * Stale age (s) of entries without `revalidate` (static pages,
   * `force-cache` fetches). Same as `ttl.defaultStaleAge` of `@neshca/cache-handler`.
   * Default one year.
   */
  defaultStaleAge?: number;
  /**
   * Expire age (s) from the stale age, i.e. how long an entry is kept in Redis.
   * Same as `ttl.estimateExpireAge` of `@neshca/cache-handler`; the second
   * argument exposes the `expire` Next.js computed for pages/routes.
   * Default `(staleAge) => staleAge`.
   */
  estimateExpireAge?: (staleAge: number, context: { expire: number | undefined }) => number;
  /**
   * Extra retention (s) of `fetch`/`unstable_cache` entries after their stale
   * time, so an invalidated entry can still be served stale while it is
   * refreshed in the background. Default one year (legacy `@neshca` setups). `0` disables.
   */
  fetchStaleRetentionSeconds?: number;
  /**
   * Keys that must never be cached. Default `isAssetKey` (`/_next/`,
   * `/image(s)/`, `/static(s)/`, `.js`, `.css`, `.jpg`, `.jpeg`, `.png`,
   * `.webp`). `false` caches everything.
   */
  shouldSkip?: ((key: string) => boolean) | false;
  /**
   * In-process LRU used when Redis is unavailable (every `set` also writes it).
   * Default `{ maxItems: 1000, maxBytes: 100 MB }`. `false` disables it.
   */
  fallback?: LruOptions | false;
  /**
   * What `revalidateTag`/`revalidatePath` do when Redis cannot be updated.
   * The local state is updated and the write is replayed once Redis is back in
   * both cases. `"throw"` (default) also rejects so the caller (server action,
   * webhook) knows the invalidation did not reach other instances yet.
   */
  onTagUpdateError?: 'throw' | 'ignore';
}

interface StoredEntry {
  /** value */
  v: IncrementalCacheValue | null;
  /** lastModified (ms) */
  m: number;
  /** tags */
  t: string[];
  /** lifespan */
  l: LifespanParameters;
  /** cacheControl */
  c?: CacheControl;
}

interface State {
  common: ResolvedCommon;
  lru: BufferLru | undefined;
  options: IncrementalCacheHandlerOptions;
}

function tagsFromHeaders(value: IncrementalCacheValue | null): string[] | undefined {
  const header = value?.headers?.[NEXT_CACHE_TAGS_HEADER];
  if (typeof header === 'string') return header.split(',').filter(Boolean);
  if (Array.isArray(header)) return header.flatMap((h) => h.split(',')).filter(Boolean);
  return undefined;
}

/**
 * Shared implementation. Next.js creates one handler instance per request, so
 * all state lives in `State`, created once per `createIncrementalCacheHandler`.
 */
export class RedisIncrementalCache {
  constructor(private readonly state: State) {}

  private get common(): ResolvedCommon {
    return this.state.common;
  }

  private skip(key: string): boolean {
    const predicate = this.state.options.shouldSkip ?? isAssetKey;
    return predicate !== false && predicate(key);
  }

  private redisKey(key: string): string {
    return `${this.common.entryPrefix}${key}`;
  }

  private async read(key: string, now: number): Promise<Buffer | null | undefined> {
    const { client, timeoutMs, log } = this.common;
    const lru = this.state.lru;
    if (!client) return lru?.get(key, now);
    try {
      await ensureReady(client, timeoutMs);
      return await promiseWithTimeout(client.getBuffer(this.redisKey(key)), timeoutMs);
    } catch (error) {
      log('get', 'Redis read failed, using the in-memory fallback', error);
      return lru?.get(key, now);
    }
  }

  async get(key: string, ctx: IncrementalGetContext = {}): Promise<IncrementalCacheEntry | null> {
    if (this.skip(key)) return null;
    const { tags, now: clock, log } = this.common;
    const now = clock();
    const [data] = await Promise.all([this.read(key, now), tags.sync(now)]);
    if (!data) return null;

    let entry: StoredEntry;
    try {
      entry = await decode<StoredEntry>(data);
    } catch (error) {
      log('decode', `ignoring an undecodable entry for ${key}`, error);
      return null;
    }

    // Second granularity, like @neshca: valid until the end of `expireAt`.
    if (entry.l.expireAt < Math.floor(now / 1000)) {
      this.state.lru?.delete(key);
      return null;
    }

    let lastModified = entry.m;
    const allTags = uniqueTags(entry.t, ctx.tags, ctx.softTags);
    if (allTags.length > 0) {
      if (tags.isExpired(allTags, entry.m, now)) return null;
      if (tags.isStale(allTags, entry.m)) {
        // Invalidated with a profile (`revalidateTag(tag, 'max')`): a fetch with a
        // finite revalidate is served stale and refreshed in the background;
        // anything else is regenerated.
        const revalidate = ctx.revalidate || entry.v?.revalidate;
        if (entry.v?.kind !== 'FETCH' || typeof revalidate !== 'number' || revalidate <= 0) return null;
        lastModified = Math.min(lastModified, now - (revalidate + 1) * 1000);
      }
    }

    return {
      lastModified,
      value: entry.v,
      tags: entry.t,
      lifespan: entry.l,
      ...(entry.c ? { cacheControl: entry.c } : {}),
    };
  }

  async set(key: string, value: IncrementalCacheValue | null, ctx: IncrementalSetContext = {}): Promise<void> {
    if (this.skip(key)) return;
    const { client, timeoutMs, log, now: clock, maxTtlSeconds } = this.common;
    const options = this.state.options;
    const now = clock();
    const nowSeconds = Math.floor(now / 1000);

    const revalidate = ctx.cacheControl?.revalidate || ctx.revalidate || value?.revalidate || false;
    const staleAge = typeof revalidate === 'number' && revalidate > 0 ? revalidate : (options.defaultStaleAge ?? ONE_YEAR_SECONDS);
    const estimate = options.estimateExpireAge ?? ((age: number) => age);
    const expireAge = Math.min(Math.floor(estimate(staleAge, { expire: ctx.cacheControl?.expire })), MAX_INT32);
    if (!Number.isInteger(expireAge) || expireAge <= 0) {
      throw new Error(`The expire age must be a positive integer but got a ${expireAge}.`);
    }
    const staleAt = nowSeconds + staleAge;
    let expireAt = nowSeconds + expireAge;
    if (value?.kind === 'FETCH') {
      expireAt = Math.max(expireAt, staleAt + (options.fetchStaleRetentionSeconds ?? ONE_YEAR_SECONDS));
    }
    expireAt = Math.min(expireAt, nowSeconds + maxTtlSeconds);
    if (expireAt * 1000 < now) return;

    const tags =
      value?.kind === 'FETCH' || !value
        ? (ctx.tags ?? (Array.isArray(value?.tags) ? (value.tags as string[]) : []))
        : (tagsFromHeaders(value) ?? ctx.tags ?? []);

    const stored: StoredEntry = {
      v: value,
      m: now,
      t: tags,
      l: { lastModifiedAt: nowSeconds, staleAge, staleAt, expireAge, expireAt, revalidate },
      ...(ctx.cacheControl ? { c: ctx.cacheControl } : {}),
    };

    let data: Buffer;
    try {
      data = await encode(stored, this.common);
    } catch (error) {
      log('encode', `cannot serialize the entry for ${key}`, error);
      return;
    }
    const expiresAtMs = (expireAt + 1) * 1000;
    this.state.lru?.set(key, data, expiresAtMs);
    if (!client) return;
    try {
      await ensureReady(client, timeoutMs);
      // `now` can be fractional (default `performance` clock) and Redis only accepts an integer `PX`.
      const ttlMs = Math.max(1, Math.min(Math.ceil(expiresAtMs - now), maxTtlSeconds * 1000));
      await promiseWithTimeout(client.set(this.redisKey(key), data, 'PX', ttlMs), timeoutMs);
    } catch (error) {
      log('set', 'Redis write failed (entry kept in the in-memory fallback)', error);
    }
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    const list = uniqueTags(typeof tags === 'string' ? [tags] : tags);
    if (list.length === 0) return;
    const write = this.common.tags.update(list, durations, this.common.now());
    if ((this.state.options.onTagUpdateError ?? 'throw') === 'throw') await write;
    else await write.catch(() => {});
  }

  resetRequestCache(): void {}
}

/**
 * Creates the class to export from the module referenced by `cacheHandler`
 * in `next.config`. Covers ISR (App and Pages Router), route handlers,
 * `fetch`, `unstable_cache`, `revalidateTag`, `revalidatePath`, and the image
 * cache when `images.customCacheHandler` is enabled.
 */
export type RedisCacheHandlerClass = new (ctx?: NextCacheHandlerContext) => RedisIncrementalCache;

export function createIncrementalCacheHandler(options: IncrementalCacheHandlerOptions = {}): RedisCacheHandlerClass {
  let state: State | undefined;
  const getState = (ctx: NextCacheHandlerContext | undefined): State =>
    (state ??= {
      common: resolveCommon(options, ctx?.serverDistDir),
      lru: options.fallback === false ? undefined : new BufferLru(options.fallback ?? {}),
      options,
    });

  return class RedisCacheHandler extends RedisIncrementalCache {
    constructor(ctx?: NextCacheHandlerContext) {
      super(getState(ctx));
    }
  };
}
