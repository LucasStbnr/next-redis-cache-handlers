import { cacheTag } from 'next/cache';
import { connection } from 'next/server';

async function value() {
  'use cache: remote';
  cacheTag('remote-tag');
  // No per-instance env var here: Next hashes the env vars read by a cached function into its key.
  return crypto.randomUUID();
}

// 'use cache: remote': cacheHandlers.remote.
export async function GET() {
  await connection();
  return Response.json({ value: await value() });
}
