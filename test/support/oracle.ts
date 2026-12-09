/**
 * Reference models ("oracles") of the Next.js 16 cache contracts, written from
 * the Next.js semantics (tagsManifest, IncrementalCache, default "use cache"
 * handler) without Redis, codecs, clocks or concurrency. A cluster of handler
 * instances must be indistinguishable from ONE oracle.
 */

export interface TagState {
  stale?: number;
  expired?: number;
}

export class TagOracle {
  readonly tags = new Map<string, TagState>();

  /** `revalidateTag`/`updateTag`/`revalidatePath`, Next.js default handler semantics. */
  update(tags: string[], durations: { expire?: number } | undefined, now: number) {
    for (const tag of tags) {
      const previous = this.tags.get(tag) ?? {};
      if (durations) {
        this.tags.set(tag, { ...previous, stale: now, ...(durations.expire !== undefined ? { expired: now + durations.expire * 1000 } : {}) });
      } else {
        this.tags.set(tag, { ...previous, expired: now });
      }
    }
  }

  expired(tags: string[], timestamp: number, now: number) {
    return tags.some((tag) => {
      const expired = this.tags.get(tag)?.expired;
      return expired !== undefined && expired <= now && expired > timestamp;
    });
  }

  stale(tags: string[], timestamp: number) {
    return tags.some((tag) => (this.tags.get(tag)?.stale ?? 0) > timestamp);
  }

  expiration(tags: string[]) {
    return Math.max(0, ...tags.map((tag) => this.tags.get(tag)?.expired ?? 0));
  }
}

export type IsrOutcome =
  | { state: 'miss' }
  | { state: 'fresh'; marker: string }
  | { state: 'stale'; marker: string };

interface IsrEntry {
  marker: string;
  kind: 'FETCH' | 'APP_PAGE';
  writtenAt: number;
  revalidate: number | false;
  tags: string[];
  expireAtMs: number;
}

/**
 * What `IncrementalCache.get` ends up doing with the handler result
 * (fresh / served stale + background revalidation / regenerated).
 * Lifespan rules are those of a legacy `@neshca/cache-handler` setup
 * (`defaultStaleAge`, expire = stale age, fetch entries kept one more year).
 */
export class IsrOracle {
  readonly entries = new Map<string, IsrEntry>();
  constructor(
    readonly tags: TagOracle,
    readonly config: { defaultStaleAge: number; fetchStaleRetentionSeconds: number },
  ) {}

  set(key: string, entry: Omit<IsrEntry, 'expireAtMs'>) {
    const nowSeconds = Math.floor(entry.writtenAt / 1000);
    const staleAge = entry.revalidate || this.config.defaultStaleAge;
    let expireAt = nowSeconds + staleAge;
    if (entry.kind === 'FETCH') expireAt = Math.max(expireAt, nowSeconds + staleAge + this.config.fetchStaleRetentionSeconds);
    this.entries.set(key, { ...entry, expireAtMs: (expireAt + 1) * 1000 });
  }

  get(key: string, softTags: string[], now: number): IsrOutcome {
    const entry = this.entries.get(key);
    // Second granularity (like @neshca): valid until the end of `expireAt`.
    if (!entry || entry.expireAtMs <= now) return { state: 'miss' };
    const tags = [...entry.tags, ...softTags];
    if (this.tags.expired(tags, entry.writtenAt, now)) return { state: 'miss' };
    const finite = typeof entry.revalidate === 'number' && entry.revalidate > 0;
    if (this.tags.stale(tags, entry.writtenAt)) {
      return entry.kind === 'FETCH' && finite ? { state: 'stale', marker: entry.marker } : { state: 'miss' };
    }
    if (finite && now - entry.writtenAt > (entry.revalidate as number) * 1000) return { state: 'stale', marker: entry.marker };
    return { state: 'fresh', marker: entry.marker };
  }
}

export type UseCacheOutcome = { state: 'miss' } | { state: 'hit'; marker: string; revalidate: number };

interface UseCacheModelEntry {
  marker: string;
  tags: string[];
  timestamp: number;
  revalidate: number;
  expire: number;
}

export class UseCacheOracle {
  readonly entries = new Map<string, UseCacheModelEntry>();
  constructor(readonly tags: TagOracle) {}

  set(key: string, entry: UseCacheModelEntry) {
    if (entry.expire === 0) return;
    this.entries.set(key, entry);
  }

  get(key: string, softTags: string[], now: number): UseCacheOutcome {
    const entry = this.entries.get(key);
    if (!entry || now > entry.timestamp + entry.expire * 1000) return { state: 'miss' };
    const tags = [...entry.tags, ...softTags];
    if (this.tags.expired(tags, entry.timestamp, now)) return { state: 'miss' };
    return { state: 'hit', marker: entry.marker, revalidate: this.tags.stale(tags, entry.timestamp) ? -1 : entry.revalidate };
  }
}

/** Interprets a `cacheHandler.get` result exactly like Next.js 16.5 `IncrementalCache.get`. */
export function interpretIncremental(
  result: { lastModified: number; value: { kind: string; revalidate?: number | false; data?: unknown; html?: unknown } | null } | null,
  now: number,
): IsrOutcome {
  if (!result || !result.value) return { state: 'miss' };
  const marker = result.value.kind === 'FETCH' ? String((result.value.data as { body: string }).body) : String(result.value.html);
  if (result.value.kind === 'FETCH') {
    const revalidate = result.value.revalidate as number | false;
    const age = (now - (result.lastModified || 0)) / 1000;
    return age > (revalidate as number) ? { state: 'stale', marker } : { state: 'fresh', marker };
  }
  const revalidate = (result as { cacheControl?: { revalidate: number | false } }).cacheControl?.revalidate;
  if (typeof revalidate === 'number' && result.lastModified + revalidate * 1000 < now) return { state: 'stale', marker };
  return { state: 'fresh', marker };
}
