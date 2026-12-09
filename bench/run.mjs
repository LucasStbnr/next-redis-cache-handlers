// Benchmark: latency (p50/p99) and Redis commands per operation against a real Redis.
//
//   npm run build && npm run bench
//   REDIS_URL=redis://localhost:6379 BENCH_ITERATIONS=5000 npm run bench
//   PARITY_REFERENCE_HANDLER=/path/to/cache-handler.cjs npm run bench   # also measures a legacy @neshca handler
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { Redis } from 'ioredis';

const require = createRequire(import.meta.url);
const { createIncrementalCacheHandler, createUseCacheHandler } = require('../dist/index.cjs');

const ITERATIONS = Number(process.env.BENCH_ITERATIONS ?? 2000);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 64);
const refHandler = process.env.PARITY_REFERENCE_HANDLER;

async function startRedis() {
  if (process.env.REDIS_URL) return { url: process.env.REDIS_URL, stop: async () => {} };
  const orbstack = path.join(os.homedir(), '.orbstack/run/docker.sock');
  if (!process.env.DOCKER_HOST && !existsSync('/var/run/docker.sock') && existsSync(orbstack)) process.env.DOCKER_HOST = `unix://${orbstack}`;
  process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';
  const { GenericContainer } = await import('testcontainers');
  const container = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
  return { url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`, stop: () => container.stop() };
}

function newClient(url) {
  const client = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 0, enableAutoPipelining: true, lazyConnect: true });
  client.on('error', () => {});
  const counter = { n: 0 };
  const original = client.sendCommand.bind(client);
  client.sendCommand = (command, ...rest) => {
    counter.n++;
    return original(command, ...rest);
  };
  return { client, counter };
}

const html = '<html>' + 'x'.repeat(20_000) + '</html>';
const page = (i) => ({
  kind: 'APP_PAGE',
  html,
  rscData: Buffer.from('r'.repeat(8_000) + i),
  headers: { 'x-next-cache-tags': '_N_T_/layout,_N_T_/products,product' },
  status: 200,
  postponed: undefined,
  segmentData: new Map([['/_tree', Buffer.from('tree')]]),
});
const fetchEntry = (i) => ({ kind: 'FETCH', data: { headers: {}, body: JSON.stringify({ id: i, payload: 'p'.repeat(2_000) }), status: 200, url: 'https://api/x' }, revalidate: 3600 });
const stream = (text) => new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(text)), c.close()) });
const pageCtx = { kind: 'APP_PAGE', softTags: ['_N_T_/layout', '_N_T_/products'], isFallback: false };
const fetchCtx = { kind: 'FETCH', fetchCache: true, tags: ['product'], softTags: ['_N_T_/products'] };

async function measure(name, counter, fn) {
  // Warm-up (scripts loaded, connections ready), then sequential latency, then throughput.
  for (let i = 0; i < 50; i++) await fn(i);
  const samples = [];
  counter.n = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const t = performance.now();
    await fn(i);
    samples.push(performance.now() - t);
  }
  const commands = counter.n / ITERATIONS;
  samples.sort((a, b) => a - b);
  let next = 0;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < ITERATIONS) await fn(next++);
  }));
  const throughput = ITERATIONS / ((performance.now() - t0) / 1000);
  return {
    op: name,
    'p50 ms': +samples[Math.floor(samples.length * 0.5)].toFixed(3),
    'p99 ms': +samples[Math.floor(samples.length * 0.99)].toFixed(3),
    'cmds/op': +commands.toFixed(2),
    [`ops/s (x${CONCURRENCY})`]: Math.round(throughput),
  };
}

async function benchOurs(url, compression) {
  const { client, counter } = newClient(url);
  await client.connect();
  const keyPrefix = `bench:${compression}:`;
  const Handler = createIncrementalCacheHandler({ redis: client, keyPrefix, defaultStaleAge: 600, logger: false, compression });
  const isr = new Handler({});
  const uc = createUseCacheHandler({ redis: client, keyPrefix, logger: false, compression });
  const label = (s) => `${s}${compression === 'none' ? '' : ` [${compression}]`}`;
  const rows = [
    await measure(label('page set'), counter, (i) => isr.set(`/route-cache/app_page/p${i % 100}`, page(i), { cacheControl: { revalidate: 60, expire: 31_536_000 } })),
    await measure(label('page get (hit)'), counter, (i) => isr.get(`/route-cache/app_page/p${i % 100}`, pageCtx)),
    await measure(label('page get (miss)'), counter, (i) => isr.get(`/route-cache/app_page/missing${i}`, pageCtx)),
    await measure(label('fetch set'), counter, (i) => isr.set(`fetch-${i % 100}`, fetchEntry(i), { fetchCache: true, tags: ['product'], revalidate: 3600 })),
    await measure(label('fetch get (hit)'), counter, (i) => isr.get(`fetch-${i % 100}`, fetchCtx)),
    await measure(label('use cache set'), counter, (i) =>
      uc.set(`uc-${i % 100}`, Promise.resolve({ value: stream('v'.repeat(4_000)), tags: ['product'], stale: 300, timestamp: Date.now(), revalidate: 900, expire: 3600 }))),
    await measure(label('use cache refreshTags+get'), counter, async (i) => {
      await uc.refreshTags();
      const entry = await uc.get(`uc-${i % 100}`, ['_N_T_/products']);
      if (entry) await new Response(entry.value).arrayBuffer();
    }),
    await measure(label('revalidateTag'), counter, (i) => isr.revalidateTag(`bench-tag-${i % 10}`, { expire: 31_536_000 })),
  ];
  client.disconnect();
  return rows;
}

async function benchReference(url) {
  const { client, counter } = newClient(url);
  await client.connect();
  const requireRef = createRequire(refHandler);
  const source = readFileSync(refHandler, 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(source, {
    require: (name) => (/^\.{1,2}\/(.*\/)?redis-client(\.[cm]?js)?$/.test(name) ? { KEY_PREFIX: 'bench:legacy:', getRedisClient: () => client } : requireRef(name)),
    module, exports: module.exports, process, console: { ...console, error() {}, log() {} }, Date, Buffer,
  });
  const isr = new module.exports({ serverDistDir: path.join(path.dirname(refHandler), '.next-bench-missing', 'server'), dev: false });
  const rows = [
    await measure('legacy page set', counter, (i) => isr.set(`/route-cache/app_page/p${i % 100}`, page(i), { cacheControl: { revalidate: 60, expire: 31_536_000 } })),
    await measure('legacy page get (hit)', counter, (i) => isr.get(`/route-cache/app_page/p${i % 100}`, pageCtx)),
    await measure('legacy page get (miss)', counter, (i) => isr.get(`/route-cache/app_page/missing${i}`, pageCtx)),
    await measure('legacy fetch set', counter, (i) => isr.set(`fetch-${i % 100}`, fetchEntry(i), { fetchCache: true, tags: ['product'], revalidate: 3600 })),
    await measure('legacy fetch get (hit)', counter, (i) => isr.get(`fetch-${i % 100}`, fetchCtx)),
    await measure('legacy revalidateTag', counter, (i) => isr.revalidateTag(`bench-tag-${i % 10}`)),
  ];
  client.disconnect();
  return rows;
}

const redis = await startRedis();
try {
  console.log(`Node ${process.version}, ${ITERATIONS} iterations, Redis ${redis.url}`);
  const rows = [...(await benchOurs(redis.url, 'none')), ...(await benchOurs(redis.url, 'gzip'))];
  if (refHandler) rows.push(...(await benchReference(redis.url)));
  console.table(rows);
} finally {
  await redis.stop();
}
