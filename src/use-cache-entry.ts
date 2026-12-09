import { optionsFromEnv } from './options';
import { createUseCacheHandler } from './use-cache';

/** Ready-to-use `cacheHandlers` entry, configured from the environment. */
const handler = createUseCacheHandler({
  ...optionsFromEnv(),
  ...(process.env.NEXT_REDIS_CACHE_FALLBACK === 'memory' ? { fallback: 'memory' as const } : {}),
});

export default handler;
