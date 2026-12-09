import { createHash } from 'node:crypto';
import { ensureReady, type RedisClient } from './client';
import { promiseWithTimeout } from './helpers';

/**
 * Distributed tag invalidation state, shared by `cacheHandler` and
 * `cacheHandlers` in the same process.
 *
 * Model (same as Next.js' in-memory `tagsManifest`):
 *   stale[tag]   = time (ms) of the last `revalidateTag(tag, profile)`:
 *                  entries written before it are stale (served while revalidating)
 *   expired[tag] = time (ms) from which entries written before it are expired:
 *                  `now` for `updateTag`/`revalidatePath`/`revalidateTag(tag)`,
 *                  `now + profile.expire` for `revalidateTag(tag, profile)`
 *
 * Redis layout (three keys in the same Cluster hash slot):
 *   <prefix>tags:{<prefix>tags}:stale     HASH tag -> ms
 *   <prefix>tags:{<prefix>tags}:expired   HASH tag -> ms
 *   <prefix>tags:{<prefix>tags}:log       ZSET tag -> Redis server time of last update
 *
 * Every process keeps a local copy and pulls only tags changed since its last
 * pull (one EVALSHA round trip, coalesced across concurrent requests).
 * Old tags are garbage collected after `retentionMs` (> max entry TTL, so no
 * entry that could be affected by the tag still exists) and the three keys
 * carry a TTL refreshed on every write.
 */

export interface TagDurations {
  expire?: number;
}

interface TagUpdate {
  stale?: number;
  expired?: number;
}

const UPDATE_SCRIPT = `
if redis.replicate_commands then pcall(redis.replicate_commands) end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local retention = tonumber(ARGV[1])
for i = 2, #ARGV, 3 do
  local tag = ARGV[i]
  if ARGV[i + 1] ~= '' then redis.call('HSET', KEYS[1], tag, ARGV[i + 1]) end
  if ARGV[i + 2] ~= '' then redis.call('HSET', KEYS[2], tag, ARGV[i + 2]) end
  redis.call('ZADD', KEYS[3], now, tag)
end
local old = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now - retention, 'LIMIT', 0, 500)
if #old > 0 then
  redis.call('HDEL', KEYS[1], unpack(old))
  redis.call('HDEL', KEYS[2], unpack(old))
  redis.call('ZREM', KEYS[3], unpack(old))
end
for k = 1, 3 do redis.call('PEXPIRE', KEYS[k], retention) end
return tostring(now)
`;

const SYNC_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local tags = redis.call('ZRANGEBYSCORE', KEYS[3], ARGV[1], '+inf')
local s, e = {}, {}
local n = #tags
local i = 1
while i <= n do
  local j = math.min(i + 999, n)
  local chunk = { unpack(tags, i, j) }
  local sv = redis.call('HMGET', KEYS[1], unpack(chunk))
  local ev = redis.call('HMGET', KEYS[2], unpack(chunk))
  for k = 1, #chunk do
    s[#s + 1] = sv[k] or ''
    e[#e + 1] = ev[k] or ''
  end
  i = j + 1
end
return { tostring(now), tags, s, e }
`;

const UPDATE_SHA = createHash('sha1').update(UPDATE_SCRIPT).digest('hex');
const SYNC_SHA = createHash('sha1').update(SYNC_SCRIPT).digest('hex');

/**
 * EVALSHA with an EVAL fallback on NOSCRIPT. `defineCommand` is not used on
 * purpose: custom commands break ioredis auto-pipelining on clients created
 * by the application (`pipeline[functionName] is not a function`).
 */
async function runScript<T>(client: RedisClient, script: string, sha: string, keys: string[], args: string[]): Promise<T> {
  try {
    return (await client.evalsha(sha, keys.length, ...keys, ...args)) as T;
  } catch (error) {
    if (!String((error as Error)?.message).includes('NOSCRIPT')) throw error;
    return (await client.eval(script, keys.length, ...keys, ...args)) as T;
  }
}

export interface TagStoreOptions {
  client: RedisClient | undefined;
  keyPrefix: string;
  timeoutMs: number;
  /** How long tag records are kept (ms). Must exceed the longest entry TTL. */
  retentionMs: number;
  /** Minimum delay between two pulls (ms). 0 = pull on every read (coalesced). */
  syncIntervalMs: number;
  log: (key: string, message: string, error?: unknown) => void;
}

/** Window re-read on every pull to absorb Redis clock adjustments (ms). */
const SYNC_OVERLAP_MS = 1000;

export class TagStore {
  readonly stale = new Map<string, number>();
  readonly expired = new Map<string, number>();
  private readonly keys: [string, string, string];
  private cursor = '-inf';
  private lastSyncAt = 0;
  private inflightSync: Promise<void> | undefined;
  private batch = new Map<string, TagUpdate>();
  private batchPromise: Promise<void> | undefined;
  /** Updates that could not be written to Redis; replayed once it is back. */
  private readonly pending = new Map<string, TagUpdate>();
  private flushing: Promise<void> | undefined;
  /** Local write sequence: a pull started before a local update must not revert it. */
  private seq = 0;
  private readonly touchedAt = new Map<string, number>();
  /** Tags with a local update not yet acknowledged by Redis. */
  private readonly unconfirmed = new Map<string, number>();

  constructor(private readonly options: TagStoreOptions) {
    const inner = `${options.keyPrefix.replace(/[{}]/g, '')}tags`;
    const base = `${options.keyPrefix}tags:{${inner}}`;
    this.keys = [`${base}:stale`, `${base}:expired`, `${base}:log`];
    options.client?.on('ready', () => {
      if (this.pending.size > 0) void this.replay();
    });
  }

  get redisKeys(): readonly string[] {
    return this.keys;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** `true` if one of `tags` expired after `timestamp` and the expiry is reached. */
  isExpired(tags: Iterable<string>, timestamp: number, now: number): boolean {
    for (const tag of tags) {
      const expired = this.expired.get(tag);
      if (expired !== undefined && expired <= now && expired > timestamp) return true;
    }
    return false;
  }

  /** `true` if one of `tags` was marked stale after `timestamp`. */
  isStale(tags: Iterable<string>, timestamp: number): boolean {
    for (const tag of tags) {
      const stale = this.stale.get(tag);
      if (stale !== undefined && stale > timestamp) return true;
    }
    return false;
  }

  /**
   * Latest expiry of `tags` (0 if none), for `cacheHandlers.getExpiration`.
   * Same as the Next.js default handler: future expiries are included.
   */
  expiration(tags: Iterable<string>): number {
    let max = 0;
    for (const tag of tags) {
      const expired = this.expired.get(tag);
      if (expired !== undefined && expired > max) max = expired;
    }
    return max;
  }

  /** Pulls tag changes from Redis. Never throws; on failure local knowledge is kept. */
  sync(now = Date.now()): Promise<void> {
    const client = this.options.client;
    if (!client) return Promise.resolve();
    if (this.inflightSync) return this.inflightSync;
    if (this.options.syncIntervalMs > 0 && now - this.lastSyncAt < this.options.syncIntervalMs) {
      return Promise.resolve();
    }
    const startSeq = this.seq;
    this.inflightSync = (async () => {
      try {
        await ensureReady(client, this.options.timeoutMs);
        const [serverNow, tags, stale, expired] = await promiseWithTimeout(
          runScript<[string, string[], string[], string[]]>(client, SYNC_SCRIPT, SYNC_SHA, [...this.keys], [String(this.cursor)]),
          this.options.timeoutMs,
        );
        for (let i = 0; i < tags.length; i++) {
          const tag = tags[i]!;
          if ((this.touchedAt.get(tag) ?? -1) >= startSeq || this.pending.has(tag) || this.unconfirmed.has(tag)) continue;
          if (stale[i]) this.stale.set(tag, Number(stale[i]));
          if (expired[i]) this.expired.set(tag, Number(expired[i]));
        }
        this.cursor = String(Number(serverNow) - SYNC_OVERLAP_MS);
        if (this.seq === startSeq) this.touchedAt.clear();
        this.lastSyncAt = now;
        if (this.pending.size > 0) void this.replay();
      } catch (error) {
        this.options.log('tags-sync', 'could not read tag invalidations from Redis', error);
      } finally {
        this.inflightSync = undefined;
      }
    })();
    return this.inflightSync;
  }

  /**
   * Applies `revalidateTag`/`updateTag` semantics locally (read-your-writes) and
   * writes them to Redis. Calls made in the same tick (Next.js calls both
   * `cacheHandler.revalidateTag` and `cacheHandlers.*.updateTags`) are merged
   * into a single round trip. Rejects if Redis could not be updated; the update
   * is then kept and replayed when Redis is reachable again.
   */
  update(tags: readonly string[], durations: TagDurations | undefined, now = Date.now()): Promise<void> {
    for (const tag of tags) {
      const update: TagUpdate = durations
        ? { stale: now, ...(durations.expire !== undefined ? { expired: now + durations.expire * 1000 } : {}) }
        : { expired: now };
      this.touchedAt.set(tag, this.seq++);
      const previous = this.batch.get(tag);
      if (!previous && this.options.client) this.unconfirmed.set(tag, (this.unconfirmed.get(tag) ?? 0) + 1);
      const merged = previous ? mergeConcurrent(previous, update) : update;
      if (merged.stale !== undefined) this.stale.set(tag, merged.stale);
      if (merged.expired !== undefined) this.expired.set(tag, merged.expired);
      if (this.options.client) this.batch.set(tag, merged);
    }
    if (!this.options.client) return Promise.resolve();
    this.batchPromise ??= new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        const batch = this.batch;
        this.batch = new Map();
        this.batchPromise = undefined;
        this.write(batch)
          .finally(() => {
            for (const tag of batch.keys()) {
              const count = (this.unconfirmed.get(tag) ?? 1) - 1;
              if (count > 0) this.unconfirmed.set(tag, count);
              else this.unconfirmed.delete(tag);
            }
          })
          .then(resolve, reject);
      });
    });
    return this.batchPromise;
  }

  /** Writes pending updates (older) together with `batch` (newer). */
  private async write(batch: Map<string, TagUpdate>): Promise<void> {
    const client = this.options.client!;
    const updates = new Map(this.pending);
    for (const [tag, update] of batch) updates.set(tag, { ...updates.get(tag), ...update });
    this.pending.clear();
    if (updates.size === 0) return;
    const args: string[] = [String(this.options.retentionMs)];
    for (const [tag, update] of updates) {
      args.push(tag, update.stale !== undefined ? String(update.stale) : '', update.expired !== undefined ? String(update.expired) : '');
    }
    try {
      await ensureReady(client, this.options.timeoutMs);
      await promiseWithTimeout(runScript<string>(client, UPDATE_SCRIPT, UPDATE_SHA, [...this.keys], args), this.options.timeoutMs);
    } catch (error) {
      for (const [tag, update] of updates) {
        this.pending.set(tag, { ...update, ...this.pending.get(tag) });
      }
      this.options.log('tags-update', `could not write ${updates.size} tag invalidation(s) to Redis, will retry`, error);
      throw error;
    }
  }

  /** Re-sends updates that failed during an outage. */
  replay(): Promise<void> {
    if (this.flushing || this.pending.size === 0) return this.flushing ?? Promise.resolve();
    this.flushing = this.write(new Map())
      .catch(() => {})
      .finally(() => {
        this.flushing = undefined;
      });
    return this.flushing;
  }
}

/** Same-tick updates for one tag: keep the strongest invalidation. */
function mergeConcurrent(a: TagUpdate, b: TagUpdate): TagUpdate {
  const stale = a.stale === undefined ? b.stale : b.stale === undefined ? a.stale : Math.max(a.stale, b.stale);
  const expired =
    a.expired === undefined ? b.expired : b.expired === undefined ? a.expired : Math.min(a.expired, b.expired);
  return { ...(stale !== undefined ? { stale } : {}), ...(expired !== undefined ? { expired } : {}) };
}

const STORES = Symbol.for('next-redis-cache-handlers.tag-stores');
type GlobalWithStores = typeof globalThis & {
  [STORES]?: { byClient: WeakMap<RedisClient, Map<string, TagStore>>; local: Map<string, TagStore> };
};

/** Returns the process-wide store for (client, keyPrefix), creating it on first use. */
export function getTagStore(options: TagStoreOptions): TagStore {
  const registry = ((globalThis as GlobalWithStores)[STORES] ??= { byClient: new WeakMap(), local: new Map() });
  let stores: Map<string, TagStore>;
  if (options.client) {
    stores = registry.byClient.get(options.client) ?? new Map();
    registry.byClient.set(options.client, stores);
  } else {
    stores = registry.local;
  }
  let store = stores.get(options.keyPrefix);
  if (!store) {
    store = new TagStore(options);
    stores.set(options.keyPrefix, store);
  }
  return store;
}
