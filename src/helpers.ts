export const MAX_INT32 = 2 ** 31 - 1;
export const ONE_YEAR_SECONDS = 31_536_000;
export const IMPLICIT_TAG_PREFIX = '_N_T_';
export const NEXT_CACHE_TAGS_HEADER = 'x-next-cache-tags';

/** `true` for Next.js implicit (path based) tags such as `_N_T_/blog/layout`. */
export function isImplicitTag(tag: string): boolean {
  return tag.startsWith(IMPLICIT_TAG_PREFIX);
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Operation timed out after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Races `operation` against a timer. Same contract as `@neshca/cache-handler`:
 * a timeout that is not a finite number in `]0, MAX_INT32]` disables the timer.
 */
export function promiseWithTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_INT32) {
    return operation;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(timeoutMs)), timeoutMs);
    timer.unref?.();
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const ASSET_DIRECTORY = /\/(?:_next|images?|statics?)\//;
const ASSET_EXTENSION = /\.(?:js|css|jpe?g|png|webp)$/i;

/**
 * Default "do not cache" predicate: static assets and images (`/_next/`,
 * `/image(s)/`, `/static(s)/`, `.js`, `.css`, `.jpg`, `.jpeg`, `.png`, `.webp`),
 * the skip list commonly used with `@neshca/cache-handler`.
 */
export function isAssetKey(key: string): boolean {
  return ASSET_DIRECTORY.test(key) || ASSET_EXTENSION.test(key);
}

export function clampTtlSeconds(seconds: number, maxSeconds: number): number {
  return Math.max(1, Math.min(Math.ceil(seconds), maxSeconds, MAX_INT32));
}

export function uniqueTags(...lists: Array<readonly string[] | undefined>): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const tag of list) if (typeof tag === 'string' && tag.length > 0) set.add(tag);
  }
  return [...set];
}

export type Logger = Pick<Console, 'warn' | 'error'> & { debug?: (...args: unknown[]) => void };

/**
 * Default clock: wall-clock milliseconds read through `performance`, like Next.js's own cache handlers.
 * With `cacheComponents`, Next.js treats `Date.now()`/`new Date()` inside a prerender as unstable IO and
 * aborts the prerender; cache handlers run inside it, so they must not read the time through `Date`.
 */
export function performanceNow(): number {
  return performance.timeOrigin + performance.now();
}

/** Logs at most one message per `key` every `intervalMs` to avoid log storms during outages. */
export function createThrottledLogger(logger: Logger | false | undefined, now: () => number = performanceNow, intervalMs = 30_000) {
  const last = new Map<string, number>();
  return (key: string, message: string, error?: unknown) => {
    if (!logger) return;
    const time = now();
    const previous = last.get(key) ?? 0;
    if (time - previous < intervalMs) return;
    last.set(key, time);
    logger.warn(`[next-redis-cache-handlers] ${message}`, error instanceof Error ? error.message : error ?? '');
  };
}
