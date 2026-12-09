import { connection } from 'next/server';

// `fetch` data cache: cacheHandler (FETCH entries), tag `upstream`.
export async function GET() {
  await connection();
  const res = await fetch(process.env.E2E_UPSTREAM_URL, { cache: 'force-cache', next: { tags: ['upstream'] } });
  return Response.json({ value: await res.text() });
}
