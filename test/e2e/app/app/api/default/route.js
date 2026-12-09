import { cacheTag } from 'next/cache';
import { connection } from 'next/server';

async function value() {
  'use cache';
  cacheTag('default-tag');
  // No per-instance env var here: Next hashes the env vars read by a cached function into its key.
  return crypto.randomUUID();
}

// 'use cache': cacheHandlers.default.
export async function GET() {
  await connection();
  return Response.json({ value: await value() });
}
