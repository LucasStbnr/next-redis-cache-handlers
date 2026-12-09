import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createRedisClient, type RedisClient } from '../../src/client';
import { Clock, createInstance, fetchValue, readStream, uniquePrefix, useCacheEntry } from '../support/handlers';

/**
 * Sentinel topology with real containers: a Sentinel monitoring the test
 * Redis started by Testcontainers. Sentinel announces the container IP;
 * `natMap` maps it to the published port (as behind NAT in production).
 * Skipped when the suite runs against an external `REDIS_URL`.
 */
const masterIp = inject('redisContainerIp');

const canRun = masterIp !== undefined;

describe.skipIf(!canRun)('Redis Sentinel', () => {
  let sentinel: StartedTestContainer;
  let clients: RedisClient[] = [];

  beforeAll(async () => {
    const orbstack = path.join(os.homedir(), '.orbstack/run/docker.sock');
    if (!process.env.DOCKER_HOST && !existsSync('/var/run/docker.sock') && existsSync(orbstack)) process.env.DOCKER_HOST = `unix://${orbstack}`;
    process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';
    const { GenericContainer, Wait } = await import('testcontainers');
    const conf = [`port 26379`, `sentinel monitor mymaster ${masterIp} 6379 1`, `sentinel down-after-milliseconds mymaster 5000`].join('\\n');
    sentinel = await new GenericContainer(process.env.REDIS_IMAGE ?? 'redis:7-alpine')
      .withExposedPorts(26379)
      .withCommand(['sh', '-c', `printf '${conf}\\n' > /tmp/s.conf && exec redis-sentinel /tmp/s.conf`])
      .withWaitStrategy(Wait.forLogMessage(/monitor master mymaster/))
      .start();
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) c.disconnect();
    await sentinel?.stop();
  });

  it('two instances connected through Sentinel share entries and invalidations', async () => {
    const published = new URL(inject('redisUrl'));
    const natMap = { [`${masterIp}:6379`]: { host: published.hostname, port: Number(published.port) } };
    const connect = () =>
      createRedisClient({ sentinels: [{ host: sentinel.getHost(), port: sentinel.getMappedPort(26379) }], sentinelMasterName: 'mymaster', redisOptions: { natMap } });
    clients = [connect(), connect()];
    const prefix = uniquePrefix('sentinel');
    const clock = new Clock();
    const [a, b] = clients.map((c) => createInstance(c, prefix, clock, { isr: { timeoutMs: 5000 }, uc: { timeoutMs: 5000 } }));
    await a!.isr.set('f', fetchValue('F', 60), { fetchCache: true, tags: ['t'], revalidate: 60 });
    await a!.uc.set('u', Promise.resolve(useCacheEntry('U', ['t'], clock.now())));
    expect((await b!.isr.get('f', { kind: 'FETCH', tags: ['t'] }))?.value).toMatchObject({ data: { body: 'F' } });
    const hit = await b!.uc.get('u', []);
    expect(hit && (await readStream(hit.value))).toBe('U');
    clock.advance(10);
    await a!.uc.updateTags(['t']);
    await b!.uc.refreshTags();
    expect(await b!.uc.get('u', [])).toBeUndefined();
    expect(await b!.isr.get('f', { kind: 'FETCH', tags: ['t'] })).toBeNull();
  });
});
