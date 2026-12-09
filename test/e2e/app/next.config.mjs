import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** @type {import('next').NextConfig} */
export default {
  cacheComponents: true,
  cacheHandler: path.join(root, 'dist/incremental.cjs'),
  cacheHandlers: {
    default: path.join(root, 'dist/use-cache.cjs'),
    remote: path.join(root, 'dist/use-cache.cjs'),
  },
  cacheMaxMemorySize: 0,
  distDir: process.env.E2E_DIST_DIR || '.next',
  outputFileTracingRoot: root,
  turbopack: { root },
};
