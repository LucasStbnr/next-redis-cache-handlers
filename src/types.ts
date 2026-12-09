/**
 * Minimal structural types for the Next.js 16 cache handler contracts, so the
 * package does not need `next` at type-check time.
 */

export interface CacheControl {
  revalidate: number | false;
  expire?: number;
}

/** A value stored through `cacheHandler` (`IncrementalCacheValue` in Next.js). */
export type IncrementalCacheValue = {
  kind: 'FETCH' | 'APP_PAGE' | 'APP_ROUTE' | 'PAGES' | 'REDIRECT' | 'IMAGE' | (string & {});
  revalidate?: number | false;
  headers?: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
};

export interface IncrementalGetContext {
  kind?: string;
  /** Explicit tags of a `fetch`/`unstable_cache` call. */
  tags?: string[];
  /** Implicit tags (`_N_T_/...`) of the current route. */
  softTags?: string[];
  revalidate?: number | false;
  fetchUrl?: string;
  [key: string]: unknown;
}

export interface IncrementalSetContext {
  fetchCache?: boolean;
  tags?: string[];
  revalidate?: number | false;
  cacheControl?: CacheControl;
  fetchUrl?: string;
  isImplicitBuildTimeCache?: boolean;
  [key: string]: unknown;
}

/** Lifespan of an entry, in seconds since epoch (same shape as `@neshca/cache-handler`). */
export interface LifespanParameters {
  lastModifiedAt: number;
  staleAge: number;
  staleAt: number;
  expireAge: number;
  expireAt: number;
  revalidate: number | false | undefined;
}

export interface IncrementalCacheEntry {
  lastModified: number;
  value: IncrementalCacheValue | null;
  tags: readonly string[];
  lifespan: LifespanParameters;
  cacheControl?: CacheControl;
}

/** Options Next.js passes to `new CacheHandler(options)`. */
export interface NextCacheHandlerContext {
  dev?: boolean;
  serverDistDir?: string;
  revalidatedTags?: string[];
  maxMemoryCacheSize?: number;
  fetchCacheKeyPrefix?: string;
  [key: string]: unknown;
}

/** `cacheHandlers` entry contract (`use cache`, `use cache: remote`). */
export interface UseCacheEntry {
  value: ReadableStream<Uint8Array>;
  tags: string[];
  stale: number;
  timestamp: number;
  expire: number;
  revalidate: number;
}

export interface UseCacheHandler {
  get(cacheKey: string, softTags: string[]): Promise<UseCacheEntry | undefined>;
  set(cacheKey: string, pendingEntry: Promise<UseCacheEntry>): Promise<void>;
  refreshTags(): Promise<void>;
  getExpiration(tags: string[]): Promise<number>;
  updateTags(tags: string[], durations?: { expire?: number }): Promise<void>;
}
