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

Releases are made by [semantic-release](https://github.com/semantic-release/semantic-release) from the **Release** workflow. For now it is started manually (Actions → Release → Run workflow); the `dry_run` input, on by default, only prints the next version and release notes. Once npm publishing is set up, the workflow will run on every push to `main`. It runs lint, typecheck, unit, integration and e2e tests, then semantic-release computes the next version from the commits since the last tag:

| Commit | Release | Example (from 0.4.2) |
|---|---|---|
| `fix: …`, `perf: …` | patch | 0.4.3 |
| `feat: …` | minor | 0.5.0 |
| `BREAKING CHANGE:` footer, or `!` after the type (`feat!: …`) | major | 1.0.0 |
| `docs`, `test`, `refactor`, `build`, `ci`, `chore`, `style` | none | — |

It then publishes to npm with provenance (trusted publishing, no token), creates the Git tag and the GitHub release. CI never pushes commits: release notes live in [GitHub Releases](https://github.com/LucasStbnr/next-redis-cache-handlers/releases), which is the changelog, and the `version` in `package.json` stays a placeholder (`0.0.0-development`) in the repository; the published package gets the real version. Never edit it by hand.

The release tooling (semantic-release and its plugins) has its own `release/package.json` and `release/package-lock.json`, installed only by the Release workflow with `npm ci --prefix release`. It is kept apart from the library's dev dependencies because the `npm` package it depends on bundles `tar`, `glob` and `minimatch`: bundled dependencies cannot be overridden, so Dependabot cannot patch them and their alerts only concern this release tooling. Dependabot bumps the versions in `release/` separately. To try it locally: `npm ci --prefix release`, then `release/node_modules/.bin/semantic-release --dry-run --no-ci`.

Note: semantic-release has no special 0.x rule. While the version is 0.x, a breaking change releases 1.0.0.

### One-time setup (maintainer)

1. Start the version line at 0.x: tag the first commit `v0.0.0` and push the tag (`git push origin v0.0.0`). Without a tag, the first release is 1.0.0.
2. npm trusted publishing can only be configured for a package that already exists. Bootstrap the first release with either:
   - a granular npm token with publish rights, stored as the `NPM_TOKEN` secret of the `release` environment (the workflow already passes it to semantic-release), deleted after step 3; or
   - a manual `npm publish --access public` of the first version, followed by its tag `vX.Y.Z` on the matching commit.
3. On npmjs.com → package → Settings → Trusted publishing: GitHub Actions, repository `LucasStbnr/next-redis-cache-handlers`, workflow `release.yml`, and allow `npm publish` (new configurations only allow `npm stage publish` by default). Then set *Publishing access* to require 2FA and disallow tokens.
4. Run the Release workflow with `dry_run` checked, then unchecked. To release on every push, add `push: { branches: [main] }` to the `on:` block of `.github/workflows/release.yml`.

## Code of conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
