# next-redis-cache-handlers

Redis cache handlers for **Next.js 16**, covering the whole server cache:

| Next.js API | Handler |
|---|---|
| ISR / App Router pages and route handlers, Pages Router, `fetch` cache, `unstable_cache`, `revalidateTag`, `revalidatePath`, `updateTag` | `cacheHandler` → `next-redis-cache-handlers/incremental` |
| `'use cache'`, `'use cache: remote'` (and any `'use cache: <name>'`), `cacheTag`, `cacheLife` | `cacheHandlers` → `next-redis-cache-handlers/use-cache` |

Both handlers share one ioredis client per process and one distributed tag state, so a `revalidateTag` reaches every instance and both caches.

- Redis standalone, **Sentinel** and **Cluster** (ioredis).
- Built to fail fast: when Redis is down or slow, a request never waits more than `timeoutMs` (500 ms by default). The cache then behaves as empty, or uses an in-memory fallback.
- 1 Redis command per write, 1 GET plus at most one shared tag sync per read, no `KEYS`/`SCAN`, a TTL on every key.
- Binary encoding with optional gzip/brotli compression. No base64 or JSON inflation of RSC payloads.
- Tested against a real Redis: model-based tests with an oracle, several instances, outages and partitions, Sentinel, and a differential test against a legacy `@neshca/cache-handler` 1.9 setup.

> Status: pre-release (`0.x`), not published yet. Versions are computed from commit messages by semantic-release (see [CONTRIBUTING](CONTRIBUTING.md)).

## Why a new library (fork vs. from scratch)

| Option | Covers `cacheHandlers` (`'use cache'`)? | Verdict |
|---|---|---|
| Fork `@neshca/cache-handler` | No (built for the legacy `cacheHandler` only) | Unmaintained; its `get`/`set` shape and versioned-tag model don't map to `get`/`set`/`refreshTags`/`getExpiration`/`updateTags`. A fork would mean rewriting the core while inheriting its debt. |
| Fork `@fortedigital/nextjs-cache-handler` (3.4.0) | No (its README states `cacheHandlers` and `'use cache'` are not supported yet) | Maintained, but the missing part is precisely what we need. Adding it would be a large upstream change with no control over release timing; contributing upstream remains possible later. |
| Reuse `Facilitra/next-cache-handler` | Yes, `'use cache'` only | Small single-URL handler that silently falls back to process memory; no Sentinel/Cluster options, no legacy `cacheHandler`, no shared tag state between the two caches. Too narrow to fork. |
| Official `cache-handler-redis` example (vercel/next.js) | Yes | A reference, not a package: no timeouts, no outage handling, no tests. Used as the starting point for the contract. |
| **From scratch, TypeScript, following the Next.js `cacheHandlers` docs** | Yes | **Chosen.** Small surface, contract-first design, and room for the lessons from production (fail-fast timeouts, `enableOfflineQueue: false`, TTL from `expire`, shared tag timestamps, no double write) and for oracle/model-based tests. |

## Contents

- [Why a new library (fork vs. from scratch)](#why-a-new-library-fork-vs-from-scratch)
- [Installation](#installation)
- [Next.js configuration](#nextjs-configuration)
- [Configuration reference](#configuration-reference)
- [How it works](#how-it-works)
- [Guarantees](#guarantees)
- [Limits and known differences](#limits-and-known-differences)
- [Operations](#operations)
- [Migrating from @neshca/cache-handler](#migrating-from-neshcacache-handler)
- [Parity matrix](#parity-matrix)
- [Benchmark](#benchmark)
- [Development and tests](#development-and-tests)

## Installation

```sh
npm install next-redis-cache-handlers ioredis
```

Requirements: Next.js ≥ 16, Node.js ≥ 20.9, ioredis 5.x (≥ 5.4) and Redis ≥ 6.2 (the library uses Lua scripts with `EVALSHA` and `TIME`).

Only **ioredis 5.x** is supported for now. ioredis 6 will be added once these performance regressions are fixed in a release:

- [redis/ioredis#2205](https://github.com/redis/ioredis/issues/2205): loading ioredis 6.0.0 slows down string operations in the whole process (fixed in 6.1.0).
- [redis/ioredis#2328](https://github.com/redis/ioredis/issues/2328): the 6.x RESP decoder uses about 4.5× more CPU than v5 (fixed on `main`, not released in 6.1.1).
- [redis/ioredis#2314](https://github.com/redis/ioredis/issues/2314): with large values read concurrently, the V8 heap grows about 2× more than with v5 (open).

## Next.js configuration

### Zero-code setup (environment variables)

```js
// next.config.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/** @type {import('next').NextConfig} */
export default {
  cacheComponents: true, // required for 'use cache'
  // ISR, pages, route handlers, fetch, unstable_cache
  cacheHandler: require.resolve('next-redis-cache-handlers/incremental'),
  cacheMaxMemorySize: 0, // Next's own in-memory cache would hide other instances' writes
  // 'use cache' and 'use cache: remote'
  cacheHandlers: {
    default: require.resolve('next-redis-cache-handlers/use-cache'),
    remote: require.resolve('next-redis-cache-handlers/use-cache'),
  },
};
```

Then set one of the following:

```sh
REDIS_URL=redis://user:pass@redis:6379/0
# or Sentinel
REDIS_SENTINEL_ADDRESSES=sentinel-1:26379,sentinel-2:26379,sentinel-3:26379
REDIS_SENTINEL_MASTER_SET=mymaster
# or Cluster
REDIS_CLUSTER_NODES=node-1:6379,node-2:6379,node-3:6379

NEXT_REDIS_CACHE_PREFIX=myapp:
```

| Variable | Meaning |
|---|---|
| `REDIS_URL` | `redis://` or `rediss://` URL of a standalone server |
| `REDIS_SENTINEL_ADDRESSES`, `REDIS_SENTINEL_MASTER_SET` | Sentinel nodes (`host:port,…`) and master name (`REDIS_SENTINEL_NAME` is also accepted) |
| `REDIS_SENTINEL_USERNAME`, `REDIS_SENTINEL_PASSWORD` | Sentinel credentials |
| `REDIS_CLUSTER_NODES` | Cluster seed nodes (`host:port,…`) |
| `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_DB`, `REDIS_TLS=true`, `REDIS_CONNECT_TIMEOUT_MS` | Connection |
| `NEXT_REDIS_CACHE_PREFIX` | Key prefix (`keyPrefix`) |
| `NEXT_REDIS_CACHE_TIMEOUT_MS` | `timeoutMs` |
| `NEXT_REDIS_CACHE_MAX_TTL_SECONDS` | `maxTtlSeconds` |
| `NEXT_REDIS_CACHE_COMPRESSION` | `none`, `gzip` or `brotli` |
| `NEXT_REDIS_CACHE_DEFAULT_STALE_AGE` | `defaultStaleAge` of the `incremental` entry |
| `NEXT_REDIS_CACHE_FALLBACK=memory` | `fallback: 'memory'` for the `use-cache` entry |
| `NEXT_REDIS_CACHE_BUILD_ID_NAMESPACE=true` | `buildIdNamespace: true` |
| `NEXT_REDIS_CACHE_DISABLED=true` | Disable Redis (in-memory only) |

If no Redis is configured, the handlers log one warning and work in memory only.

### Programmatic setup

Create your own modules and point `next.config` at them:

```js
// cache-handler.mjs  → cacheHandler: require.resolve('./cache-handler.mjs')
import { createIncrementalCacheHandler } from 'next-redis-cache-handlers';

export default createIncrementalCacheHandler({
  redis: {
    sentinels: [{ host: 'sentinel-1', port: 26379 }, { host: 'sentinel-2', port: 26379 }],
    sentinelMasterName: 'mymaster',
    password: process.env.REDIS_PASSWORD,
  },
  keyPrefix: 'myapp:',
  defaultStaleAge: 600,
  compression: 'gzip',
});
```

```js
// use-cache-handler.mjs  → cacheHandlers: { default: require.resolve('./use-cache-handler.mjs'), remote: … }
import { createUseCacheHandler } from 'next-redis-cache-handlers';

export default createUseCacheHandler({
  redis: { url: process.env.REDIS_URL },
  keyPrefix: 'myapp:',
});
```

Connection options passed as an object share one ioredis client per process: two modules with the same options use the same connection. You can also pass your own ioredis `Redis` or `Cluster` instance, or a factory `() => client`. In that case, keep the safe options below.

## Configuration reference

Options common to both handlers:

| Option | Default | Description |
|---|---|---|
| `redis` | environment | Connection options (`url`, `sentinels` + `sentinelMasterName`, `clusterNodes`, `username`, `password`, `db`, `tls`, `connectTimeoutMs`, `redisOptions`, `clusterOptions`), an ioredis client, or a factory |
| `keyPrefix` | `""` | Prefix of every key |
| `buildIdNamespace` | `false` | Prefix entries with the build id (`true` reads `.next/BUILD_ID`, or pass a string). Tags are not namespaced, so invalidations reach every build |
| `timeoutMs` | `500` | Upper bound of every Redis operation. On timeout: miss (read), fallback only (write), rejected invalidation (see below) |
| `maxTtlSeconds` | 1 year | Cap of every TTL and of the retention of tag invalidations |
| `compression` / `compressionThreshold` | `none` / `1024` | `gzip` or `brotli`, used only above the threshold and when it actually saves space |
| `tagSyncIntervalMs` | `0` | Minimum delay between two pulls of tag invalidations. `0` pulls on every read, with concurrent pulls coalesced into one. A higher value saves a round trip per read but lets an invalidation take up to that delay to reach other instances |
| `enableDuringBuild` | `false` | Use Redis during `next build` (by default the build runs without Redis, like `@neshca`) |
| `disabled` | `false` | In-memory only |
| `logger` | `console` | `{ warn }`, or `false`. Warnings are throttled, at most one per kind every 30 s |

`createIncrementalCacheHandler` only:

| Option | Default | Description |
|---|---|---|
| `defaultStaleAge` | 1 year | Stale age (s) of entries without `revalidate` (`@neshca` `ttl.defaultStaleAge`; set `600` to keep a 10-minute legacy setting) |
| `estimateExpireAge` | `(stale) => stale` | How long an entry is kept after it was written (`@neshca` `ttl.estimateExpireAge`). The second argument exposes Next's `expire` |
| `fetchStaleRetentionSeconds` | 1 year | Extra retention of `fetch`/`unstable_cache` entries after their stale time, so they can be served stale while revalidating |
| `shouldSkip` | `isAssetKey` | Keys never cached: `/_next/`, `/image(s)/`, `/static(s)/`, `.js`, `.css`, `.jpg`, `.jpeg`, `.png`, `.webp`. `false` caches everything |
| `fallback` | `{ maxItems: 1000, maxBytes: 100 MB }` | In-process LRU written on every `set` and read when Redis fails. `false` disables it |
| `onTagUpdateError` | `"throw"` | `"ignore"` to swallow invalidation errors (the `@neshca` behaviour) |

`createUseCacheHandler` only:

| Option | Default | Description |
|---|---|---|
| `fallback` | `"none"` | `"memory"`: read and write an in-process LRU when Redis is unavailable (`memory` options) |
| `onTagUpdateError` | `"throw"` | As above |

Other exports: `createRedisClient` (client with the safe options), `getSharedRedisClient`, `redisConnectionFromEnv`, `optionsFromEnv`, `isImplicitTag`, `isAssetKey`, `promiseWithTimeout`, `TimeoutError`, `encode`/`decode`.

## How it works

### Keys

| Key | Type | Content | TTL |
|---|---|---|---|
| `<prefix>[<buildId>:]<next key>` | string | `cacheHandler` entry | see below |
| `<prefix>[<buildId>:]uc:<next key>` | string | `use cache` entry | `timestamp + expire − now` |
| `<prefix>tags:{<prefix>tags}:stale` | hash | tag → time of the last `revalidateTag(tag, profile)` | `maxTtlSeconds + 1 day`, refreshed on write |
| `<prefix>tags:{<prefix>tags}:expired` | hash | tag → time from which older entries are expired | same |
| `<prefix>tags:{<prefix>tags}:log` | sorted set | tag → Redis time of its last update | same, old tags garbage collected |

The three tag keys share one Cluster hash slot (`{…}` hash tag), so the Lua scripts work in Cluster mode.

`cacheHandler` entries keep the `@neshca` lifespan:
- `staleAge = revalidate`, or `defaultStaleAge` when `revalidate` is `false`;
- `expireAge = estimateExpireAge(staleAge)`;
- `fetch` entries are also kept `fetchStaleRetentionSeconds` after their stale time;
- everything is capped by `maxTtlSeconds`.

### Tag invalidation

The state mirrors Next.js' own in-memory tags manifest:
- `revalidateTag(tag, profile)` marks entries written before now as **stale** (served while revalidating) and makes them expire after `profile.expire`;
- `updateTag(tag)`, `revalidatePath(path)` (implicit `_N_T_` tags) and `revalidateTag(tag)` without a profile expire them **immediately**.

Each process keeps a local copy of the tag state. On each read it pulls only the tags changed since its last pull: one `EVALSHA`, shared by all concurrent requests and pipelined with the entry `GET`. Invalidations issued in the same tick, from both handlers, are merged into one `EVALSHA`. The writing process applies them locally at once, so it always reads its own invalidations.

Scripts are sent with `EVALSHA`, falling back to `EVAL` on `NOSCRIPT`. ioredis `defineCommand` is deliberately not used: it is broken with `enableAutoPipelining` (`pipeline[name] is not a function`, followed by an uncaught `results[i] is not iterable`).

### Safe client defaults

`enableOfflineQueue: false`, `maxRetriesPerRequest: 0`, `enableAutoPipelining: true`, `lazyConnect: true`. Without `enableOfflineQueue: false`, commands queue forever while ioredis reconnects, for example when Sentinels are unreachable, and requests hang. The first request does not wait for the initial connection longer than `timeoutMs`.

## Guarantees

Each guarantee is checked by the test suite against a real Redis:

- **One cache for N instances.** For any history of `set`, `get`, `revalidateTag`, `revalidatePath` and time spent, run on 3 instances, every read gives what a single Next.js server would give (fresh, stale or miss, plus the payload). This is the model-based test against an oracle.
- **Read your invalidations.** After `revalidateTag` returns, the calling instance never serves the invalidated data, even if Redis is down.
- **Bounded latency.** With Redis refusing connections, unreachable (partition) or with unreachable Sentinels, every operation completes within `timeoutMs` (with some margin).
- **Invalidation outage recovery.** An invalidation that cannot reach Redis is rejected (by default), applied locally, then replayed when Redis is back, and other instances then see it.
- **No unbounded keys.** Every key has a TTL; tag records are garbage collected.
- **Fidelity.** Buffers, `segmentData` Maps, headers, status, `cacheControl` and tags round-trip unchanged.
- **No wasted writes.** A `use cache` set that is already in flight for the same key in the same process is dropped, a read waits for the in-flight set, and entries with `expire: 0` or errored streams are never stored.

## Limits and known differences

- **Clocks.** Entry ages use the instances' clocks; tag invalidation times are written by the caller's clock. Keep the servers in sync with NTP. A skew of S ms can make an entry written just before an invalidation look written after it, or the other way round.
- **Last write wins.** Two instances regenerating the same key concurrently both write; the last one stays. This is the same as `@neshca`. There is no distributed lock, so a stampede on a cold key costs one render per instance, not one per request.
- **`revalidateTag` in a route handler is applied after the response.** Next.js runs the invalidations of a route handler in the background (`waitUntil`), after the response is sent, so a request sent right after it may still get the old entry for a few milliseconds, on any instance. Server actions and `updateTag` wait for the invalidation before responding.
- **Replay after an outage.** An invalidation replayed after an outage carries its original time. If another instance has meanwhile invalidated the same tag with a later time, the later one is kept for `stale`/`expired` (max/min merge). Invalidations emitted while Redis is down only reach the other instances after Redis comes back.
- **`revalidateTag` rejects when Redis is unavailable** (`onTagUpdateError: 'throw'`), so a webhook or server action can retry or report it. `@neshca` handlers usually swallowed the error. Use `'ignore'` for the old behaviour.
- **Fallback is per process.** The `cacheHandler` LRU fallback only contains what this process wrote; during an outage, instances do not share anything.
- **`use cache` default fallback is a miss** (`fallback: 'none'`): during an outage, `use cache` functions run every time. Use `fallback: 'memory'` if your functions are expensive.
- **Entries are not readable by other libraries.** The format is a binary codec (version byte, compression byte, JSON + raw binary parts), not the base64 JSON used by `@neshca`.
- **Per-instance environment variables in `use cache`.** Next.js 16.5 adds a hash of the environment variables read inside a `use cache` function to its cache key. If such a variable differs between instances (hostname, pod name, port), each instance gets its own keys and nothing is shared. Read those values outside the cached function and pass only what affects the result as arguments.
- **Sentinel/Cluster behind NAT.** If Redis reports addresses that clients cannot reach (Docker, Kubernetes port-forward), use ioredis `natMap` through `redisOptions`/`clusterOptions`.

### Differences from a legacy @neshca setup

Compared with a typical `@neshca/cache-handler` 1.9 Redis handler that stores implicit tags as timestamps and explicit tags as version counters:

| Case | Legacy @neshca handler | This library | Why |
|---|---|---|---|
| `updateTag(tag)` / `revalidateTag(tag)` without profile on a `fetch` entry with an explicit tag | served stale | miss | Next 16 semantics: no profile means immediate expiration. `revalidateTag(tag, 'max')` still serves stale, as before |
| `revalidateTag(tag, profile)` | `profile` ignored | `profile.expire` applied | Next 16 semantics |
| Explicit tags | version counters (`__tag_versions__`, `HINCRBY`) | timestamps, like implicit tags | One model for both handlers; needed for `use cache` |
| Tag hashes | no TTL, grow forever | TTL and garbage collection | |
| `revalidateTag` while Redis is down | error swallowed, other instances never learn | rejected, applied locally, replayed | |
| `segmentData` (PPR segments) | lost (Map serialized as `{}`) | kept | |
| Stored `cacheControl` | dropped | returned to Next | |
| Payload encoding | JSON with base64 | binary, optional compression | about 25% smaller, no base64 cost |

## Operations

- **Memory.** Size Redis for your pages (HTML + RSC) times the number of routes. `compression: 'gzip'` usually shrinks HTML and RSC payloads several times; measure it on your pages. Use `maxmemory-policy volatile-lru` or `allkeys-lru`: every key has a TTL, and losing an entry only costs a render.
- **Losing a tag key** (eviction, `FLUSHDB`) loses pending invalidations. Entries written before them may be served again until their TTL. Avoid evicting the tag keys with `volatile-ttl`; `*-lru` policies keep them because they are read on every request.
- **Deployments.** Use `buildIdNamespace: true` so a new build never serves pages rendered by the previous one; old keys expire on their own. Tags stay shared, so a `revalidateTag` reaches every build.
- **Purging a prefix.** Run `redis-cli --scan --pattern 'myapp:*' | xargs redis-cli unlink` outside the request path.
- **Logs.** Warnings are prefixed with `[next-redis-cache-handlers]` and throttled (one per kind every 30 s). `Redis read failed` or `Redis write failed` means Redis is slow or down; the site keeps working from the fallback.
- **Timeouts.** `timeoutMs` must stay above the Redis p99 latency for 20 KB values (well under 5 ms in normal conditions); 500 ms only matters during incidents.

## Migrating from @neshca/cache-handler

This also applies to private forks of `@neshca/cache-handler` 1.9.

1. Replace the dependency: `npm remove @neshca/cache-handler && npm install next-redis-cache-handlers ioredis`.
2. Delete your `cache-handler` module, your Redis client module and any `use cache` handler. Either point `next.config` at the package entries (environment setup above), or keep a small module:

   ```js
   // cache-handler.cjs — same behaviour as a typical @neshca setup
   const { createIncrementalCacheHandler } = require('next-redis-cache-handlers');
   module.exports = createIncrementalCacheHandler({
     keyPrefix: process.env.REDIS_KEY_PREFIX ?? 'myapp:',
     defaultStaleAge: 600,                 // ttl.defaultStaleAge
     // estimateExpireAge: (stale) => stale, // ttl.estimateExpireAge (default)
     // shouldSkip: isAssetKey,              // default: usual asset skip list
     // fallback: { maxItems: 1000 },        // local-lru
   });
   ```

3. Remove `registerInitialCache` from `instrumentation.ts`, if you used it (see below).
4. If you used Sentinel, set `REDIS_SENTINEL_ADDRESSES` and `REDIS_SENTINEL_MASTER_SET` (or the `sentinels` option).
5. The cache starts cold: old entries use another format and are ignored, and their keys expire on their own. Old tag hashes (for example `__revalidated_tags__`, `__tag_versions__`, `__sharedTags__`) are not read and can be deleted.
6. Check the call sites that relied on swallowed errors: `revalidateTag` now rejects when Redis is unavailable (or set `onTagUpdateError: 'ignore'`).

| @neshca feature | Decision |
|---|---|
| `redis-strings` handler | **Kept**: this is the core storage (one string per entry) |
| `local-lru` handler | **Kept**: `fallback` (LRU by count and bytes) |
| `experimental-redis-cluster` | **Kept**: `clusterNodes` / `REDIS_CLUSTER_NODES` (ioredis Cluster) |
| Sentinel (custom ioredis client) | **Kept**: `sentinels` / `REDIS_SENTINEL_*` |
| `isImplicitTag`, `promiseWithTimeout` | **Kept**: exported |
| `getTimeoutRedisCommandOptions` | **Dropped**: node-redis specific; `timeoutMs` covers it |
| `ttl.defaultStaleAge`, `ttl.estimateExpireAge`, lifespan (`staleAt`/`expireAt`) | **Kept**, same formulas, second granularity |
| `buildId` from `BUILD_ID` | **Kept**: `buildIdNamespace: true` |
| Handlers disabled during `next build` | **Kept**: `enableDuringBuild` to opt in |
| `redis-stack` (RedisJSON/RediSearch) | **Dropped**: needs Redis modules; a plain string is faster for whole-entry reads |
| `server` (HTTP cache server) | **Dropped**: out of scope |
| `neshCache`, `neshClassicCache` | **Dropped**: replaced by `unstable_cache` and `'use cache'` |
| `registerInitialCache`, `fallback: false` routes from `prerender-manifest.json` | **Dropped**: Next 16.5 stores pages under `/route-cache/{kind}/{sha256(route)}/{path}` keys, which these helpers do not produce, so their writes are never read. Next renders missing pages on demand and caches them on first request |

## Parity matrix

Features of a legacy `@neshca/cache-handler` 1.9 Redis setup (custom Redis handler with Sentinel, `local-lru` fallback, asset skip list, `use cache` handler), with their status and the test that proves them.

| Feature | Status | Test |
|---|---|---|
| Same observable results as the legacy handler for any history of set/get/revalidateTag(tag, 'max')/revalidatePath/time, 2 instances | ✅ identical | `test/parity/legacy-handler.test.ts` › random histories (differential, fast-check) |
| `updateTag` on a `fetch` entry | ⚠️ different on purpose (miss) | `test/parity/legacy-handler.test.ts` › documented divergence |
| ioredis + Sentinel (`REDIS_SENTINEL_ADDRESSES`, `REDIS_SENTINEL_MASTER_SET`) | ✅ | `test/integration/topologies.test.ts` (real Sentinel) |
| `enableOfflineQueue: false`, fast failure with unreachable Sentinels | ✅ | `failures.test.ts` › unreachable Sentinels fail fast |
| Configurable key prefix | ✅ | every integration test (`uniquePrefix`), `storage.test.ts` |
| Redis then local LRU chain | ✅ | `failures.test.ts` › LRU fallback; `helpers.test.ts` › BufferLru model |
| `defaultStaleAge`, lifespan, absolute expiry | ✅ | `storage.test.ts` › pages expire after revalidate (or defaultStaleAge); parity test |
| Assets skipped (`/_next/`, `/image(s)/`, `/static(s)/`, `.js`, `.css`, images) | ✅ | `helpers.test.ts` › isAssetKey; `storage.test.ts` › assets are never cached; parity test (asset keys) |
| Implicit tags (`_N_T_`) by timestamp | ✅ | parity and model tests (`revalidatePath`) |
| Explicit tags (`HINCRBY` versions in the legacy handler) | ✅ same behaviour, timestamp-based | parity and model tests (`revalidateTag`) |
| Invalidated `fetch` served stale for background revalidation, 1-year stale retention | ✅ | parity test; `storage.test.ts` › fetch entries kept one extra year |
| `buildId` from `BUILD_ID` | ✅ (opt-in) | `storage.test.ts` › buildIdNamespace |
| Handlers disabled during build | ✅ | `storage.test.ts` › next build runs without Redis |
| `promiseWithTimeout`, `isImplicitTag` | ✅ | `helpers.test.ts` |
| `use cache`: base64 stream → binary, TTL from `expire`, shared tags and soft tags, `refreshTags`/`getExpiration`/`updateTags` | ✅ | `model.test.ts` (use cache oracle), `storage.test.ts` |
| `use cache`: no duplicate write in one process | ✅ | `storage.test.ts` › concurrent duplicate set dropped |
| `use cache`: Redis down → empty cache, short timeout | ✅ | `failures.test.ts` |
| Pages Router `fallback: false` routes, `registerInitialCache` | ❌ dropped (incompatible with Next 16.5 keys) | — |
| `redis-stack`, `server`, `neshCache` | ❌ dropped | — |
| Cluster | ✅ (same slot for tag keys) | `test/unit/cluster.test.ts`; not run against a real cluster |

## Benchmark

`npm run build && npm run bench`: real Redis 7 (Docker, local), Node 25, 2,000 sequential operations for p50/p99, then 2,000 operations with 64 concurrent callers. Payloads: 20 KB HTML + 8 KB RSC page, 2 KB `fetch` body, 4 KB `use cache` stream. `cmds/op` counts the Redis commands sent per operation.

| Operation | p50 ms | p99 ms | cmds/op | ops/s (×64) |
|---|---|---|---|---|
| page set | 0.167 | 0.481 | 1 | 17,982 |
| page get (hit) | 0.154 | 0.267 | 2 | 27,078 |
| page get (miss) | 0.108 | 0.170 | 2 | 234,118 |
| fetch set | 0.117 | 0.183 | 1 | 67,260 |
| fetch get (hit) | 0.122 | 0.210 | 2 | 75,741 |
| use cache set | 0.124 | 0.191 | 1 | 55,533 |
| use cache refreshTags + get | 0.212 | 0.300 | 2 | 65,127 |
| revalidateTag | 0.125 | 0.213 | 1 | 297,553 |
| *legacy* page set | 0.239 | 0.423 | 3 | 20,753 |
| *legacy* page get (hit) | 0.226 | 0.364 | 3 | 23,141 |
| *legacy* page get (miss) | 0.092 | 0.144 | 1 | 247,538 |
| *legacy* fetch set | 0.245 | 0.334 | 3 | 42,960 |
| *legacy* fetch get (hit) | 0.243 | 0.358 | 3 | 61,858 |
| *legacy* revalidateTag | 0.135 | 0.232 | 1 | 53,394 |

*legacy* rows measure a legacy `@neshca/cache-handler` 1.9 Redis handler on the same Redis (`PARITY_REFERENCE_HANDLER=… npm run bench`).

With gzip, page set and get take about 0.05 ms more on p50 and store several times fewer bytes. The 2 commands of a read (tag sync + `GET`) are pipelined in one round trip. Concurrent reads share one tag sync, and concurrent invalidations share one script call. These figures come from a laptop with a local Redis; in production the network round trip dominates, so the command count is what matters.

## Development and tests

```sh
npm install
npm run lint && npm run typecheck && npm run build
npm test                       # starts redis:7-alpine with Testcontainers (Docker required)
REDIS_URL=redis://localhost:6379 npm test   # or use your own Redis (keys are prefixed per test)
PARITY_REFERENCE_HANDLER=/path/to/app/cache-handler.cjs npm test   # enable the differential test
MODEL_RUNS=1000 PARITY_RUNS=1000 npm test   # longer property runs
npm run test:e2e               # builds a real Next.js app and starts it twice on one Redis
npm run bench
```

The reference handler must be a CommonJS `cacheHandler` built on `@neshca/cache-handler` 1.9, resolvable with its own `node_modules`. A relative `require` of a `redis-client` module receives `{ KEY_PREFIX, getRedisClient }` from the test. The differential test is skipped when the variable is unset, which is the case in CI. On macOS with OrbStack, `DOCKER_HOST` is detected automatically.

The suite follows the [TanStack Oracles](https://tanstack.com/blog/introducing-tanstack-oracles) approach. Tests drive the system through its public API with random operation histories (fast-check), compare every observation to a reference: an executable model of Next.js' cache semantics, or the previous library. When a test fails, fast-check shrinks the history to a minimal counterexample. Failure scenarios use a TCP proxy that can refuse connections or swallow traffic.

| Suite | What it proves |
|---|---|
| `test/unit` | Codec round-trip (property), LRU against a reference model, helpers, Cluster slot of the tag keys |
| `test/integration/model.test.ts` | 3 instances on one Redis behave as one Next.js cache (`cacheHandler` + `use cache`, both kinds of invalidation, time) |
| `test/integration/failures.test.ts` | Redis down, network partition, Redis absent at start, unreachable Sentinels, invalidation during an outage |
| `test/integration/storage.test.ts` | TTLs, tag garbage collection, round trips per operation, write deduplication, payload fidelity, compression, configuration |
| `test/integration/topologies.test.ts` | Real Sentinel |
| `test/parity/legacy-handler.test.ts` | Differential test against a legacy `@neshca` handler |
| `test/e2e/next.test.ts` | Real `next build` + two `next start` on one Redis: shared `fetch`, `use cache` and `use cache: remote` entries, `revalidateTag` seen by the other instance, stale-while-revalidate with the `max` profile. CI runs it on Node 20/22/24 × Next 16.0/latest |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, commit conventions and how releases are computed. Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Lucas Stoebner
