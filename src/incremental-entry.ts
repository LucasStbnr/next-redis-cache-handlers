import { createIncrementalCacheHandler } from './incremental';
import { optionsFromEnv } from './options';

/** Ready-to-use `cacheHandler`, configured from the environment. */
const RedisCacheHandler = createIncrementalCacheHandler({
  ...optionsFromEnv(),
  ...(process.env.NEXT_REDIS_CACHE_DEFAULT_STALE_AGE
    ? { defaultStaleAge: Number(process.env.NEXT_REDIS_CACHE_DEFAULT_STALE_AGE) }
    : {}),
});

export default RedisCacheHandler;
