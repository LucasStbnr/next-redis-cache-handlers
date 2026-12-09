# 0001: Support ioredis 5.x only

- Status: accepted
- Date: 2026-12-09

## Context

The library talks to Redis through ioredis on the hot path of every Next.js request (`get`, `set`, tag sync). ioredis 6 rewrote the RESP decoder and switched to RESP3 by default (`HELLO 3`, falling back to RESP2). Several performance regressions were reported against 6.x:

- [redis/ioredis#2205](https://github.com/redis/ioredis/issues/2205): loading ioredis 6.0.0 slows down string operations in the whole process. Fixed in 6.1.0.
- [redis/ioredis#2328](https://github.com/redis/ioredis/issues/2328): the 6.x RESP decoder uses about 4.5× more CPU than v5. Fixed on `main`, not released in 6.1.1.
- [redis/ioredis#2314](https://github.com/redis/ioredis/issues/2314): with large values read concurrently, the V8 heap grows about 2× more than with v5 (`Buffer.concat` per multi-chunk reply). Open.

## Decision

The peer dependency is `ioredis ^5.4.0`. ioredis 6 is not supported until the conditions below are met. Dependabot ignores ioredis majors.

## Evidence

Measured on 2026-12-09: macOS arm64, Node 25.8.2, Redis 7 (Docker, local), ioredis 5.11.1 vs 6.1.1, same build of the library.

`npm run bench` (3,000 sequential operations; p50/p99 in ms; ops/s with 64 concurrent callers):

| Operation | v5 p50 / p99 | v6 p50 / p99 | v5 ops/s | v6 ops/s |
|---|---|---|---|---|
| fetch get (hit) | 0.106 / 0.160 | 0.111 / 0.178 | 77,620 | 74,220 |
| use cache refreshTags+get | 0.182 / 0.280 | 0.191 / 0.311 | 73,463 | 63,404 |
| page get (hit), gzip | 0.170 / 0.442 | 0.172 / 0.440 | 20,847 | 19,055 |
| revalidateTag | 0.110 / 0.162 | 0.114 / 0.173 | 358,166 | 275,206 |

Commands per operation are identical.

Large values (`#2314` scenario: 8 × 3 MB values, 20 rounds of 32 concurrent `getBuffer`, 3 runs):

| | Time | CPU | Peak RSS | Peak heap + external |
|---|---|---|---|---|
| v5.11.1 | 773–819 ms | ~980 ms | ~1,170 MB | 660–725 MB |
| v6.1.1 | 734–792 ms | ~990–1,070 ms | ~300 MB | 331–347 MB |

These measurements do **not** reproduce #2328 or #2314 for this library's workload: latency is within noise (v6 slightly slower on concurrent throughput), and v6 used less memory on large values. The decision therefore rests on the upstream reports, which come from other workloads and platforms, and on keeping one well-tested major while they are open, not on a regression observed here.

## Consequences

- Applications already on ioredis 6 get a peer dependency warning or conflict and must stay on ioredis 5 for this library.
- One major to test in CI; no RESP2/RESP3 differences to handle (`HELLO`, reply types).
- Adding v6 back widens the peer range: it is a `feat`, not a breaking change.

## Conditions to add ioredis 6 back

1. A published ioredis 6.x release that fixes #2328 and #2314.
2. `npm run bench` and the large-value scenario above show results equivalent to ioredis 5 (within run-to-run noise) on that release.
3. The full suite (unit, integration with Sentinel, e2e) passes with it; CI then tests both majors.
