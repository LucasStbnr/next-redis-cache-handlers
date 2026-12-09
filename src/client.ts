import { Cluster, Redis } from 'ioredis';
import type { ClusterOptions, RedisOptions } from 'ioredis';

export type RedisClient = Redis | Cluster;

export interface HostPort {
  host: string;
  port: number;
}

export interface RedisConnectionOptions {
  /** `redis://` or `rediss://` URL of a standalone server. */
  url?: string;
  /** Sentinel nodes. When set, `sentinelMasterName` is required. */
  sentinels?: HostPort[];
  sentinelMasterName?: string;
  sentinelUsername?: string;
  sentinelPassword?: string;
  /** Cluster seed nodes. When set, a `Cluster` client is created. */
  clusterNodes?: HostPort[];
  username?: string;
  password?: string;
  db?: number;
  tls?: boolean;
  /** TCP connect timeout (ms). Default 5000. */
  connectTimeoutMs?: number;
  /** Extra ioredis options, merged last (escape hatch). */
  redisOptions?: RedisOptions;
  /** Extra ioredis Cluster options, merged last (escape hatch). */
  clusterOptions?: ClusterOptions;
}

/**
 * Options that keep a web server responsive when Redis is down:
 * - `enableOfflineQueue: false`: commands fail immediately instead of queueing
 *   forever while (re)connecting (critical with unreachable Sentinels);
 * - `maxRetriesPerRequest: 0`: in-flight commands fail on disconnect;
 * - `enableAutoPipelining`: concurrent commands share one network write.
 */
const SAFE_DEFAULTS: RedisOptions = {
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  enableAutoPipelining: true,
  lazyConnect: true,
};

function baseRedisOptions(options: RedisConnectionOptions): RedisOptions {
  return {
    ...SAFE_DEFAULTS,
    connectTimeout: options.connectTimeoutMs ?? 5000,
    ...(options.username ? { username: options.username } : {}),
    ...(options.password ? { password: options.password } : {}),
    ...(options.db !== undefined ? { db: options.db } : {}),
    ...(options.tls ? { tls: {} } : {}),
  };
}

export function createRedisClient(options: RedisConnectionOptions): RedisClient {
  let client: RedisClient;
  if (options.clusterNodes?.length) {
    const redisOptions = baseRedisOptions(options);
    delete redisOptions.db;
    client = new Cluster(options.clusterNodes, {
      enableOfflineQueue: false,
      enableAutoPipelining: true,
      lazyConnect: true,
      redisOptions: { ...redisOptions, ...options.redisOptions },
      ...options.clusterOptions,
    });
  } else if (options.sentinels?.length) {
    if (!options.sentinelMasterName) {
      throw new Error('next-redis-cache-handlers: `sentinelMasterName` is required with `sentinels`');
    }
    client = new Redis({
      ...baseRedisOptions(options),
      sentinels: options.sentinels,
      name: options.sentinelMasterName,
      ...(options.sentinelUsername ? { sentinelUsername: options.sentinelUsername } : {}),
      ...(options.sentinelPassword ? { sentinelPassword: options.sentinelPassword } : {}),
      ...(options.tls ? { enableTLSForSentinelMode: true } : {}),
      ...options.redisOptions,
    });
  } else {
    const base = { ...baseRedisOptions(options), ...options.redisOptions };
    client = options.url ? new Redis(options.url, base) : new Redis(base);
  }
  // ioredis prints "Unhandled error event" for every failed reconnection when no
  // listener is attached. Errors are surfaced (throttled) by the handlers.
  client.on('error', () => {});
  client.connect().catch(() => {});
  return client;
}

const CLIENTS = Symbol.for('next-redis-cache-handlers.clients');
type GlobalWithClients = typeof globalThis & { [CLIENTS]?: Map<string, RedisClient> };

/**
 * One client per process and per configuration. Next.js loads `cacheHandler`
 * and `cacheHandlers` in separate module graphs (and sometimes several times);
 * `globalThis` + `Symbol.for` is the only scope they share.
 */
export function getSharedRedisClient(options: RedisConnectionOptions): RedisClient {
  const store = ((globalThis as GlobalWithClients)[CLIENTS] ??= new Map());
  const key = JSON.stringify(options);
  let client = store.get(key);
  if (!client || client.status === 'end') {
    client = createRedisClient(options);
    store.set(key, client);
  }
  return client;
}

export class RedisUnavailableError extends Error {
  constructor(status: string) {
    super(`Redis is not ready (status: ${status})`);
    this.name = 'RedisUnavailableError';
  }
}

const everReady = new WeakSet<RedisClient>();

/**
 * Resolves when the client can take commands. During the very first connection
 * it waits (bounded by `timeoutMs`) so a cold start does not miss the cache;
 * afterwards a non-ready client fails immediately (outage => no waiting at all).
 */
export function ensureReady(client: RedisClient, timeoutMs: number): Promise<void> | undefined {
  if (client.status === 'ready') {
    everReady.add(client);
    return undefined;
  }
  const initial = !everReady.has(client) && ['wait', 'connecting', 'connect'].includes(client.status);
  if (!initial) return Promise.reject(new RedisUnavailableError(client.status));
  if (client.status === 'wait') client.connect().catch(() => {});
  let ready = initialReady.get(client);
  if (!ready) {
    ready = new Promise<void>((resolve, reject) => {
      const onReady = () => {
        cleanup();
        everReady.add(client);
        resolve();
      };
      const onEnd = () => {
        cleanup();
        reject(new RedisUnavailableError(client.status));
      };
      const cleanup = () => {
        initialReady.delete(client);
        client.off('ready', onReady);
        client.off('end', onEnd);
      };
      client.once('ready', onReady);
      client.once('end', onEnd);
    });
    ready.catch(() => {});
    initialReady.set(client, ready);
  }
  return withDeadline(ready, timeoutMs, () => new RedisUnavailableError(client.status));
}

const initialReady = new WeakMap<RedisClient, Promise<void>>();

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, error: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(error()), Math.max(1, timeoutMs));
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

function parseHostPorts(value: string | undefined): HostPort[] | undefined {
  if (!value) return undefined;
  const nodes = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.lastIndexOf(':');
      const host = index > 0 ? part.slice(0, index) : part;
      const port = index > 0 ? Number(part.slice(index + 1)) : 0;
      if (!host || !Number.isInteger(port) || port <= 0) {
        throw new Error(`next-redis-cache-handlers: invalid "host:port" entry "${part}"`);
      }
      return { host, port };
    });
  return nodes.length ? nodes : undefined;
}

/**
 * Reads the connection from the environment. Returns `undefined` when nothing
 * is configured.
 *
 * - `REDIS_URL`
 * - `REDIS_SENTINEL_ADDRESSES` (`host:port,host:port`) + `REDIS_SENTINEL_MASTER_SET`
 *   (`REDIS_SENTINEL_PASSWORD`, `REDIS_SENTINEL_USERNAME`)
 * - `REDIS_CLUSTER_NODES` (`host:port,host:port`)
 * - `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_DB`, `REDIS_TLS=true`
 */
export function redisConnectionFromEnv(env: NodeJS.ProcessEnv = process.env): RedisConnectionOptions | undefined {
  const sentinels = parseHostPorts(env.REDIS_SENTINEL_ADDRESSES);
  const clusterNodes = parseHostPorts(env.REDIS_CLUSTER_NODES);
  const url = env.REDIS_URL || undefined;
  if (!sentinels && !clusterNodes && !url) return undefined;
  const options: RedisConnectionOptions = {};
  if (clusterNodes) options.clusterNodes = clusterNodes;
  else if (sentinels) {
    options.sentinels = sentinels;
    options.sentinelMasterName = env.REDIS_SENTINEL_MASTER_SET || env.REDIS_SENTINEL_NAME || 'mymaster';
    if (env.REDIS_SENTINEL_USERNAME) options.sentinelUsername = env.REDIS_SENTINEL_USERNAME;
    if (env.REDIS_SENTINEL_PASSWORD) options.sentinelPassword = env.REDIS_SENTINEL_PASSWORD;
  } else if (url) options.url = url;
  if (env.REDIS_USERNAME) options.username = env.REDIS_USERNAME;
  if (env.REDIS_PASSWORD) options.password = env.REDIS_PASSWORD;
  if (env.REDIS_DB) options.db = Number(env.REDIS_DB);
  if (env.REDIS_TLS === 'true') options.tls = true;
  if (env.REDIS_CONNECT_TIMEOUT_MS) options.connectTimeoutMs = Number(env.REDIS_CONNECT_TIMEOUT_MS);
  return options;
}
