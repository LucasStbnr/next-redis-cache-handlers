import { revalidateTag } from 'next/cache';

// POST /api/revalidate?tag=x[&profile=max]: without profile, entries expire immediately.
export async function POST(request) {
  const { searchParams } = new URL(request.url);
  const profile = searchParams.get('profile');
  revalidateTag(searchParams.get('tag'), profile ?? { expire: 0 });
  return Response.json({ ok: true });
}
