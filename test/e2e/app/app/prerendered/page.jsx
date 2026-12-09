import { cacheTag } from 'next/cache';

async function value() {
  'use cache';
  cacheTag('prerendered-tag');
  return crypto.randomUUID();
}

// Prerendered at build time: the cache handlers run inside Next's prerender,
// where reading the clock through `Date` aborts the prerender.
export default async function Page() {
  return <p id="value">{await value()}</p>;
}
