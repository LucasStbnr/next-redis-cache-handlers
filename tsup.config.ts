import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', incremental: 'src/incremental-entry.ts', 'use-cache': 'src/use-cache-entry.ts' },
  format: ['cjs', 'esm'],
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.mjs' }),
  dts: true,
  clean: true,
  target: 'node20',
  platform: 'node',
  sourcemap: true,
  splitting: false,
  cjsInterop: true,
  external: ['ioredis'],
});
