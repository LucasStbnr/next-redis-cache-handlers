import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');

/** @type {import('next').NextConfig} */
export default {
  cacheComponents: true,
  // The probes delegate to dist/ and record handler calls that abort a prerender.
  cacheHandler: path.join(here, 'probe-incremental.cjs'),
  cacheHandlers: {
    default: path.join(here, 'probe-use-cache.cjs'),
    remote: path.join(here, 'probe-use-cache.cjs'),
  },
  cacheMaxMemorySize: 0,
  distDir: process.env.E2E_DIST_DIR || '.next',
  outputFileTracingRoot: root,
  turbopack: { root },
};
