// Prerendered at build time through `cacheHandler` (fetch data cache).
export default async function Page() {
  const res = await fetch(process.env.E2E_UPSTREAM_URL, { cache: 'force-cache', next: { tags: ['prerendered-fetch'] } });
  return <p id="value">{await res.text()}</p>;
}
