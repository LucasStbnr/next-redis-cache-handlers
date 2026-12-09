# Contributing

Thanks for helping! Bug reports with a reproduction, tests and documentation fixes are all welcome.

## Setup

Requirements: Node.js ≥ 22.19 (Node 24 recommended) and Docker: the tests start Redis and Sentinel with Testcontainers, which needs Node 22.19+. The published package itself supports Node ≥ 20.9, like Next.js 16; on Node 20, run the tests with `REDIS_URL` (see below), as CI does.

```sh
git clone https://github.com/LucasStbnr/next-redis-cache-handlers.git
cd next-redis-cache-handlers
npm install          # also installs the commit-msg hook (simple-git-hooks)
```

| Command | What it does |
|---|---|
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` on sources, tests and benchmark |
| `npm run build` | Builds `dist/` (CJS + ESM + types) with tsup |
| `npm test` | Unit and integration suites against a real Redis (Testcontainers) |
| `npm run test:e2e` | Builds the package, then a real Next.js app started twice on one Redis |
| `npm run bench` | Latency and Redis commands per operation |

`REDIS_URL=redis://localhost:6379 npm test` reuses your own Redis instead of Docker (the Sentinel suite is then skipped). `MODEL_RUNS` and `PARITY_RUNS` make the property-based runs longer. See the README section *Development and tests* for the differential test against a legacy `@neshca/cache-handler` handler.

## Tests

The suite follows the [TanStack Oracles](https://tanstack.com/blog/introducing-tanstack-oracles) approach: drive the public API with random histories and compare each observation with a reference (an executable model of Next.js' cache in `test/support/oracle.ts`). A behaviour change should come with:

- an oracle/model update if it changes what Next.js observes;
- an integration test for Redis-specific behaviour (TTL, commands per operation, outages);
- an e2e test if it depends on how Next.js calls the handlers.

## Commits and pull requests

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/). The `commit-msg` hook and CI check them with commitlint.

```
<type>(<optional scope>): <summary>

<optional body>

<optional footer, e.g. BREAKING CHANGE: …>
```

Common types: `feat`, `fix`, `perf`, `docs`, `test`, `refactor`, `build`, `ci`, `chore`. Pull requests are squash-merged, so the PR title must also be a Conventional Commit.

## Releases

Releases are made by [semantic-release](https://github.com/semantic-release/semantic-release) from the **Release** workflow. It runs after the CI workflow succeeds on a push to `main` (the same lint, typecheck, unit, integration and e2e jobs as pull requests), and can be started manually (Actions → Release → Run workflow), where the `dry_run` input, on by default, only prints the next version and release notes. Each release waits for approval on the `release` environment. semantic-release computes the next version from the commits since the last tag:

| Commit | Release | Example (from 0.4.2) |
|---|---|---|
| `fix: …`, `perf: …` | patch | 0.4.3 |
| `feat: …` | minor | 0.5.0 |
| `BREAKING CHANGE:` footer, or `!` after the type (`feat!: …`) | major | 1.0.0 |
| `docs`, `test`, `refactor`, `build`, `ci`, `chore`, `style` | none | — |

It then publishes to npm with provenance (trusted publishing, no token), creates the Git tag and the GitHub release. CI never pushes commits: release notes live in [GitHub Releases](https://github.com/LucasStbnr/next-redis-cache-handlers/releases), which is the changelog, and the `version` in `package.json` stays a placeholder (`0.0.0-development`) in the repository; the published package gets the real version. Never edit it by hand.

The release tooling (semantic-release and its plugins) has its own `release/package.json` and `release/package-lock.json`, installed only by the Release workflow with `npm ci --prefix release`. It is kept apart from the library's dev dependencies because the `npm` package it depends on bundles `tar`, `glob` and `minimatch`: bundled dependencies cannot be overridden, so Dependabot cannot patch them and their alerts only concern this release tooling. Dependabot bumps the versions in `release/` separately. To try it locally: `npm ci --prefix release`, then `release/node_modules/.bin/semantic-release --dry-run --no-ci`.

Note: semantic-release has no special 0.x rule. While the version is 0.x, a breaking change releases 1.0.0.

### Release guard

Before asking for approval, the `Release guard` job checks that the latest `v*` tag reachable from `main` matches the npm `latest` version, and that `main` has not moved since CI ran. Otherwise nothing is released. The release job checks out the commit CI tested; if `main` moves before the approval, semantic-release refuses to release it and the newer push releases instead. Tags are created with the workflow's `GITHUB_TOKEN`: the `release-tags` ruleset allows creating `v*` tags but not moving or deleting them. This keeps CI from re-releasing a version published by hand, and stops automatic releases after a failed one (tag pushed, npm publish failed) until a maintainer fixes it.

### Prerequisites (maintainer)

1. The first version (0.1.0) was published by hand and tagged `v0.1.0` on its published commit (`npm view next-redis-cache-handlers@0.1.0 gitHead`). Automatic releases start from that tag.
2. On npmjs.com → package → Settings → Trusted publishing: GitHub Actions, repository `LucasStbnr/next-redis-cache-handlers`, workflow `release.yml`, environment `release`, and allow `npm publish`. Then set *Publishing access* to require 2FA and disallow tokens. The workflow publishes with OIDC and provenance only; there is no npm token.

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
