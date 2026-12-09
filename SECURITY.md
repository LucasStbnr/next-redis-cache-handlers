# Security policy

## Supported versions

Only the latest published version receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Report it privately through [GitHub security advisories](https://github.com/LucasStbnr/next-redis-cache-handlers/security/advisories/new), or by email to 34753442+LucasStbnr@users.noreply.github.com.

Include the affected version, the configuration (topology, options) and a reproduction if possible. You should get an answer within 7 days. Once a fix is released, the advisory is published with credit to the reporter, unless you prefer otherwise.

## Scope

This library stores rendered pages and data in Redis. Data cached by Next.js may contain user-specific content if your application caches it; securing access to Redis (network isolation, `AUTH`/ACL, TLS) is the responsibility of the deployment. Reports about the library itself are in scope, for example: cache poisoning across keys or prefixes, unbounded memory use, or a request blocked despite `timeoutMs`.
