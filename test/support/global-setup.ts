import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    redisUrl: string;
    redisContainerIp: string | undefined;
  }
}

/**
 * Starts a real Redis 7 with Testcontainers, unless `REDIS_URL` points to one.
 */
export default async function setup(project: TestProject) {
  if (process.env.REDIS_URL) {
    project.provide('redisUrl', process.env.REDIS_URL);
    project.provide('redisContainerIp', undefined);
    return;
  }
  const orbstack = path.join(os.homedir(), '.orbstack/run/docker.sock');
  if (!process.env.DOCKER_HOST && !existsSync('/var/run/docker.sock') && existsSync(orbstack)) {
    process.env.DOCKER_HOST = `unix://${orbstack}`;
  }
  process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';
  const { GenericContainer } = await import('testcontainers');
  const container = await new GenericContainer(process.env.REDIS_IMAGE ?? 'redis:7-alpine').withExposedPorts(6379).start();
  project.provide('redisUrl', `redis://${container.getHost()}:${container.getMappedPort(6379)}`);
  project.provide('redisContainerIp', container.getIpAddress(container.getNetworkNames()[0]!));
  return async () => {
    await container.stop();
  };
}
