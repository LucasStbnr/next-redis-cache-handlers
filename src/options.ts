import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getSharedRedisClient, redisConnectionFromEnv, type RedisClient, type RedisConnectionOptions } from './client';
import type { Compression } from './codec';
import { createThrottledLogger, ONE_YEAR_SECONDS, performanceNow, type Logger } from './helpers';
import { getTagStore, type TagStore } from './tag-store';

export interface CommonOptions {
  /**
   * Redis connection. Either connection options (a shared client is created
   * per process), an existing ioredis `Redis`/`Cluster` instance, or a factory.
   * Defaults to the environment (see `redisConnectionFromEnv`).
   */
  redis?: RedisConnectionOptions | RedisClient | (() => RedisClient | undefined);
  /** Prefix of every Redis key, e.g. `"myapp:"`. Default `""`. */
  keyPrefix?: string;
  /**
   * Prefix the keys with the Next.js build id so deployments never read each
   * other's entries (tags are not namespaced: invalidations reach every build).
   * `true` reads `<distDir>/BUILD_ID`; a string is used as is. Default `false`.
   */
  buildIdNamespace?: boolean | string;
  /** Per-operation Redis timeout (ms). On timeout the cache behaves as a miss. Default 500. */
  timeoutMs?: number;
  /** Upper bound of every TTL and retention of tag invalidations (s). Default one year. */
  maxTtlSeconds?: number;
  /** Compression of stored values. Default `"none"`. */
  compression?: Compression;
  /** Minimum size (bytes) before compressing. Default 1024. */
  compressionThreshold?: number;
  /** Minimum delay between two pulls of tag invalidations (ms). Default 0 (every read, coalesced). */
  tagSyncIntervalMs?: number;
  /** Force-disable Redis (in-memory only). */
  disabled?: boolean;
  /** Use Redis during `next build`. Default `false`: builds run without Redis. */
  enableDuringBuild?: boolean;
  /** Logger for (throttled) warnings. `false` silences everything. Default `console`. */
  logger?: Logger | false;
  /** Clock in epoch milliseconds. Default `performance.timeOrigin + performance.now()` (see README, Clocks). */
  now?: () => number;
}

export interface ResolvedCommon {
  client: RedisClient | undefined;
  keyPrefix: string;
  entryPrefix: string;
  timeoutMs: number;
  maxTtlSeconds: number;
  compression: Compression;
  compressionThreshold: number;
  now: () => number;
  log: (key: string, message: string, error?: unknown) => void;
  tags: TagStore;
}

export function isBuildPhase(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NEXT_PHASE === 'phase-production-build';
}

function isClient(value: unknown): value is RedisClient {
  return typeof value === 'object' && value !== null && typeof (value as RedisClient).defineCommand === 'function';
}

function envNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Merges explicit options with `NEXT_REDIS_CACHE_*` environment variables. */
export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): CommonOptions {
  const options: CommonOptions = {};
  if (env.NEXT_REDIS_CACHE_PREFIX !== undefined) options.keyPrefix = env.NEXT_REDIS_CACHE_PREFIX;
  const timeout = envNumber(env.NEXT_REDIS_CACHE_TIMEOUT_MS);
  if (timeout !== undefined) options.timeoutMs = timeout;
  const maxTtl = envNumber(env.NEXT_REDIS_CACHE_MAX_TTL_SECONDS);
  if (maxTtl !== undefined) options.maxTtlSeconds = maxTtl;
  const compression = env.NEXT_REDIS_CACHE_COMPRESSION;
  if (compression === 'gzip' || compression === 'brotli' || compression === 'none') options.compression = compression;
  if (env.NEXT_REDIS_CACHE_DISABLED === 'true') options.disabled = true;
  if (env.NEXT_REDIS_CACHE_BUILD_ID_NAMESPACE === 'true') options.buildIdNamespace = true;
  return options;
}

function readBuildId(serverDistDir: string | undefined): string | undefined {
  if (!serverDistDir) return undefined;
  try {
    return readFileSync(path.join(serverDistDir, '..', 'BUILD_ID'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

export function resolveCommon(options: CommonOptions, serverDistDir?: string): ResolvedCommon {
  const logger = options.logger === undefined ? console : options.logger;
  const now = options.now ?? performanceNow;
  const log = createThrottledLogger(logger, now);
  const keyPrefix = options.keyPrefix ?? '';
  const timeoutMs = options.timeoutMs ?? 500;
  const maxTtlSeconds = Math.max(1, Math.floor(options.maxTtlSeconds ?? ONE_YEAR_SECONDS));

  let client: RedisClient | undefined;
  const disabled = options.disabled || (isBuildPhase() && !options.enableDuringBuild);
  if (!disabled) {
    if (typeof options.redis === 'function') client = options.redis();
    else if (isClient(options.redis)) client = options.redis;
    else {
      const connection = options.redis ?? redisConnectionFromEnv();
      if (connection) client = getSharedRedisClient(connection);
      else log('no-config', 'no Redis configured (REDIS_URL, REDIS_SENTINEL_ADDRESSES or REDIS_CLUSTER_NODES): in-memory cache only');
    }
  }

  let buildId: string | undefined;
  if (typeof options.buildIdNamespace === 'string') buildId = options.buildIdNamespace;
  else if (options.buildIdNamespace) buildId = readBuildId(serverDistDir);
  const entryPrefix = buildId ? `${keyPrefix}${buildId}:` : keyPrefix;

  const tags = getTagStore({
    client,
    keyPrefix,
    timeoutMs,
    // A tag record must outlive every entry it may invalidate (+1 day for clock skew).
    retentionMs: (maxTtlSeconds + 86_400) * 1000,
    syncIntervalMs: options.tagSyncIntervalMs ?? 0,
    log,
  });

  return {
    client,
    keyPrefix,
    entryPrefix,
    timeoutMs,
    maxTtlSeconds,
    compression: options.compression ?? 'none',
    compressionThreshold: options.compressionThreshold ?? 1024,
    now,
    log,
    tags,
  };
}
