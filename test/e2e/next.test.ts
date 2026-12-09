import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { uniquePrefix } from '../support/handlers';

/**
 * End-to-end: a real Next.js app (test/e2e/app) built once and started twice,
 * like 2 pods sharing one Redis. Both `cacheHandler` (fetch data cache) and
 * `cacheHandlers` (`'use cache'`, `'use cache: remote'`) go through the built
 * package (`dist/`), so `npm run build` must run first (`npm run test:e2e`).
 */
const appDir = path.join(__dirname, 'app');
const root = path.resolve(__dirname, '../..');
const nextBin = path.join(root, 'node_modules/next/dist/bin/next');
const distDir = `.next-e2e`;
const probeFile = path.join(tmpdir(), `next-redis-cache-handlers-probe-${process.pid}.log`);

function run(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, [nextBin, ...args], { cwd: appDir, env: { ...process.env, ...env, E2E_DIST_DIR: distDir }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function output(child: ChildProcess): () => string {
  let text = '';
  child.stdout?.on('data', (d) => (text += d));
  child.stderr?.on('data', (d) => (text += d));
  return () => text;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(url: string, log: () => string, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${url} did not start:\n${log()}`);
}

describe('Next.js app on 2 instances sharing Redis', () => {
  const instances: { url: string; child: ChildProcess; log: () => string }[] = [];
  let upstream: Server;
  let upstreamHits = 0;

  beforeAll(async () => {
    if (!existsSync(path.join(root, 'dist/incremental.cjs'))) throw new Error('Run `npm run build` first');
    upstream = createServer((_req, res) => res.end(`upstream-${++upstreamHits}`));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const env = {
      REDIS_URL: inject('redisUrl'),
      NEXT_REDIS_CACHE_PREFIX: uniquePrefix('e2e'),
      E2E_UPSTREAM_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`,
      NEXT_TELEMETRY_DISABLED: '1',
      E2E_PROBE_FILE: probeFile,
    };
    rmSync(probeFile, { force: true });
    const build = run(['build'], env);
    const buildLog = output(build);
    const code = await new Promise((resolve) => build.on('exit', resolve));
    if (code !== 0) throw new Error(`next build failed:\n${buildLog()}`);
    for (let i = 0; i < 2; i++) {
      const port = await freePort();
      const child = run(['start', '-p', String(port), '-H', '127.0.0.1'], env);
      instances.push({ url: `http://127.0.0.1:${port}`, child, log: output(child) });
    }
    await Promise.all(instances.map((i) => waitFor(`${i.url}/`, i.log)));
  }, 300_000);

  afterAll(async () => {
    rmSync(probeFile, { force: true });
    for (const i of instances) i.child.kill();
    await new Promise((resolve) => upstream?.close(resolve));
  });

  const get = async (inst: number, route: string) => {
    const res = await fetch(`${instances[inst]!.url}${route}`);
    expect(res.status, instances[inst]!.log()).toBe(200);
    return ((await res.json()) as { value: string }).value;
  };
  // In a route handler, Next.js runs revalidateTag after the response is sent
  // (pendingWaitUntil), so other instances see it shortly after, not immediately.
  const changed = async (inst: number, route: string, previous: string) => {
    const deadline = Date.now() + 10_000;
    let value = await get(inst, route);
    while (value === previous && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      value = await get(inst, route);
    }
    return value;
  };
  const revalidate = async (inst: number, tag: string, profile?: string) => {
    const query = profile ? `tag=${tag}&profile=${profile}` : `tag=${tag}`;
    expect((await fetch(`${instances[inst]!.url}/api/revalidate?${query}`, { method: 'POST' })).status).toBe(200);
  };

  // Under cacheComponents, reading the clock through `Date` inside a prerender aborts it.
  // The handlers run inside prerenders (`next build` and runtime revalidation).
  it('handlers never abort a prerender', async () => {
    const aborted = existsSync(probeFile) ? readFileSync(probeFile, 'utf8').trim() : '';
    expect(aborted).toBe('');
    for (const route of ['/prerendered', '/prerendered-fetch']) {
      expect((await fetch(`${instances[0]!.url}${route}`)).status).toBe(200);
    }
  });

  it('cacheHandler: fetch data cache is shared and revalidateTag reaches the other instance', async () => {
    const first = await get(0, '/api/fetch');
    const hits = upstreamHits;
    expect(await get(1, '/api/fetch')).toBe(first);
    expect(upstreamHits).toBe(hits);

    await revalidate(0, 'upstream');
    const second = await changed(1, '/api/fetch', first);
    expect(second).not.toBe(first);
    expect(await get(0, '/api/fetch')).toBe(second);
  });

  for (const [route, tag] of [
    ['/api/default', 'default-tag'],
    ['/api/remote', 'remote-tag'],
  ] as const) {
    it(`cacheHandlers: ${route} is computed once for both instances and invalidated everywhere`, async () => {
      const first = await get(0, route);
      expect(await get(1, route)).toBe(first);
      expect(await get(0, route)).toBe(first);

      await revalidate(1, tag);
      const second = await changed(0, route, first);
      expect(second).not.toBe(first);
      expect(await get(1, route)).toBe(second);
    });
  }

  it("revalidateTag(tag, 'max') serves stale once, then the refreshed value on every instance", async () => {
    const first = await get(0, '/api/remote');
    await revalidate(0, 'remote-tag', 'max');
    // Stale-while-revalidate: the stale value may still be served while refreshing.
    const value = await changed(1, '/api/remote', first);
    expect(value).not.toBe(first);
    expect(await get(0, '/api/remote')).toBe(value);
  });
});
