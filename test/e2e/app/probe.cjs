// Test-only wrapper: records any handler call that aborts the Next.js prerender
// while it runs (synchronous IO such as `Date.now()` under `cacheComponents`).
const { appendFileSync } = require('node:fs');
const { workUnitAsyncStorage } = require('next/dist/server/app-render/work-unit-async-storage.external.js');

function probe(name, method) {
  return function (...args) {
    const signal = workUnitAsyncStorage.getStore()?.controller?.signal;
    const before = signal?.aborted;
    const result = method.apply(this, args);
    if (before === false && signal.aborted && process.env.E2E_PROBE_FILE) appendFileSync(process.env.E2E_PROBE_FILE, `${name}\n`);
    return result;
  };
}

module.exports = { probe };
