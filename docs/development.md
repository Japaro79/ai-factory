# Development

[← Back to the README](../README.md)

## Development

```bash
npm run build                         # compile src/ to dist/ (what the npm package runs; `npm pack` does it too)
npm test                              # unit, adapter (real git, no network) and repo-hygiene tests
npm run typecheck
npm run release:prepare -- --dry-run   # next version and release notes from the commits since the last tag
npx tsx scripts/sdk-smoke.ts          # one cheap real reviewer call
npx tsx scripts/permission-probe.ts   # checks the tool guard against the real runtime
```

`test/repo/noPersonalData.test.ts` fails if a tracked file contains a local path, a personal email or a blocked
word, so personal data cannot slip into the repo.

## Releases

A release is a `v<version>` tag, a GitHub release with notes grouped by type, and the same version in
`package.json`. Check yours with `factory --version` or `factory setup doctor`. Maintainers: see
[Releases in CONTRIBUTING.md](../CONTRIBUTING.md#releases).
