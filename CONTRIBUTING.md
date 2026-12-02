# Contributing

Thanks for helping. A few rules keep the factory safe and the repo clean.

## Workflow

1. Open an issue with the **Bug report** or **Feature request** form. Blank issues are off. The issue gets
   `status:needs-review`.
2. A maintainer reviews it and adds `status:approved` (or `status:needs-info` with a question). Build nothing before
   the approval.
3. Write the failing test first, then the code (`npm test`, `npm run typecheck` must pass).
4. Keep commits small and use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, …).
5. Update the README when you add or change a command, an option or a config field.
6. Open the PR from the template. Its description says `Closes #N` (or Fixes, Resolves, Refs) for the approved issue.

## Checks on every pull request

`main` only changes through pull requests, and these checks must pass before a merge:

| Check | What it verifies |
|-------|------------------|
| `test (<os>, node <22 or 24>)` | `npm ci`, `npm run typecheck` and `npm test` on Ubuntu and Windows, Node 22 and 24 |
| `PR policy` | At most 400 changed lines of production code, and every linked issue carries `status:approved` |

- **Size budget.** A review should fit in about an hour. Only production code counts: tests and docs written with it
  are excluded, so the budget never pushes toward fewer tests. Excluded paths: `test/**`, `**/*.test.ts`, `**/*.md`,
  `docs/**` and `.github/ISSUE_TEMPLATE/**` (a renamed file counts by its new name). Over 400 production lines
  (additions plus deletions), split the work into stacked PRs. When it truly cannot be split, explain why in the PR and
  a maintainer may add `size:exception`. The check reports both counts, for example
  `260 production lines (+200/-60; 620 total)`.
- **Re-running.** `PR policy` re-runs when the PR is edited, labeled or pushed to. After an issue is approved, re-run the
  check from the PR's Checks tab, or edit the PR description.
- **Trusted policy.** `PR policy` always runs the script from `main` (`pull_request_target`), never from the PR, so a PR
  cannot change the rules it is judged by. A change to the policy takes effect once it is merged.

## Releases

A release is a tag `v<version>`, a GitHub release whose body is `release-notes/v<version>.md`, and the same version in
`package.json`. Only maintainers release, and `main` still changes only through a pull request:

1. On an up-to-date, clean `main`, branch (for example `chore/release`) and run `npm run release:prepare`. Add
   `-- --dry-run` first to see the version and the notes without writing anything.
2. It reads the Conventional Commits since the last `v*` tag (all history for the first release), skipping merge
   commits and counting the commits they brought. `feat` bumps minor, `fix` and a `revert` of an earlier release
   bump patch, and a breaking change (`!` or a `BREAKING CHANGE:` line in the trailing footer block) bumps major, also
   while the version is 0.x. A revert is paired with the commit it undoes by the sha in its body: both drop out, an even
   chain of reverts restores the commit, and reverting a merge drops the commits it brought. To pick the version
   yourself: `npm run release:prepare -- --version 1.0.0` (it must be higher than the current one).
   It refuses on a dirty tree, when nothing is releasable (only `docs`, `chore`, `test`...), or when
   `package.json` and the last tag disagree.
3. It writes the version to `package.json` and `package-lock.json` (root fields only) and the notes to
   `release-notes/v<version>.md`, grouped as Breaking changes, Features, Fixes and Other, with PR and issue links.
   Edit the notes by hand if you want; they are the release body.
4. Open a PR titled `chore(release): v<version>`. The notes and version files are docs and config, so they do not count
   toward the size budget. After review and the required checks, merge it.
5. The `Release` workflow (`.github/workflows/release.yml`) runs on the push to `main`. When `package.json`'s version
   has no tag yet it creates the tag on that commit and the GitHub release with the notes file; otherwise it does
   nothing. It needs no secret beyond the default `GITHUB_TOKEN`, and only that one job has `contents: write`.

Only someone who can merge to `main` can cause a release. `workflow_dispatch` re-runs a release that failed half way. A version with no notes file is not released (the job ends with a notice).
GitHub only lets users with write access to the repository start it, it skips every branch but `main`, and it can
only release what `main` already contains. An existing tag is never moved
or overwritten.

## Labels

The catalog lives in `.github/labels.json`. Apply it after changing it (it creates or updates, never deletes):

```bash
node .github/scripts/sync-labels.ts <owner>/<repo>
```

| Group | Labels | Who sets them |
|-------|--------|---------------|
| Type | `type:bug`, `type:feature`, `type:docs`, `type:refactor`, `type:chore`, `type:breaking-change` | The form, or a maintainer |
| Status | `status:needs-review`, `status:approved`, `status:needs-info` | The form sets `needs-review`; maintainers set the rest |
| Priority | `priority:high`, `priority:medium`, `priority:low` | Maintainers |
| Size | `size:exception` | Maintainers only, with a written reason in the PR |

`status:approved` and `size:exception` are gates: only a maintainer (Maintain or Admin permission) adds them. The
`factory` label and the `factory:*` labels belong to the issue factory and are managed by it.

## High-risk changes

The PR template asks for a Risk line: `Risk: none` or `Risk: item N (reason)`. A change is high risk when it touches:

1. Stored data or irreversible effects (migrations, persisted formats).
2. Security: auth, permissions, credentials, secrets, guards.
3. Contracts others use: a public command, option, config format or export.
4. Concurrency: locks, races, async ordering.
5. Delivery or environment: installers, releases, CI, dependencies.
6. Anything no test would catch.

## Architecture rules

- The core (`src/domain`, `src/application`) depends only on ports (`src/application/ports.ts`). GitHub, git, the
  Claude Agent SDK, storage and the dashboard are adapters in `src/adapters` and `src/dashboard`.
- Anything that can be decided by code (tests, approval, risk) is decided by code, never by an agent.
- An agent may only *raise* risk, never lower it.
- Every new tool an agent can use goes through the guard (`src/adapters/toolGuard.ts`) and gets a test.

## Publishing (maintainer)

The package is `@japaro79/ai-factory`; `.github/workflows/publish.yml` publishes it when a person publishes a GitHub
release, or when you run it by hand with a tag (a release created by another workflow with `GITHUB_TOKEN` does not
start it, so run it by hand then). It never runs on a pull request.

It uses npm [trusted publishing](https://docs.npmjs.com/trusted-publishers): GitHub Actions proves its identity to npm
with OIDC, so there is no npm token or repository secret, and npm adds provenance on its own. npm is retiring tokens
that bypass 2FA for publishing, so do not add one. A trusted publisher can only be configured for a package that
already exists, so the first version is published by hand. One-time setup by the owner of the npm account (2FA on):

1. Create the npm scope: sign in to npmjs.com and create the user or organization whose name is the scope of the package
   name in `package.json` (the scope of a personal account is its user name).
2. Release the first version as described in [Releases](#releases), then publish it from your machine: check out its
   tag on a clean tree, run `npm ci`, `npm run typecheck` and `npm test`, then `npm login` and
   `npm publish --access public` (npm asks for your 2FA code).
3. Configure the trusted publisher on npmjs.com (the package > Settings > Trusted publishing > GitHub Actions):
   the owner and repository exactly as they appear in `github.com/Japaro79/ai-factory`, workflow filename
   `publish.yml`, no environment, and allow `npm publish`. npm does not check these fields when you save them (they
   are case-sensitive), and a new configuration expires unless the workflow publishes successfully within 2 days, so
   set it up right before the next release you publish with the workflow. You can also run
   `npm trust github --repo <owner>/<repository> --file publish.yml --allow-publish` (npm 11.15.0 or later).
4. Optional hardening: package > Settings > Publishing access > "Require two-factor authentication and disallow
   tokens". Trusted publishing keeps working.

After that, every release is published by the workflow: if the release was created by a workflow, run
**Publish to npm** from the Actions tab and enter the tag. The job checks out the tag, refuses unless it equals `v`
plus the `package.json` version and its commit is on main, updates npm (trusted publishing needs 11.5.1 or later),
then runs `npm ci`, `typecheck` and the tests, and `npm publish --access public`.

Check a release locally without publishing: `npm pack` builds `dist/` and writes the tarball; list it with `tar -tzf`,
or install it into a throwaway folder with `npm install -g <tarball> --prefix <temp dir>`. `test/package/npm.test.ts`
does this with temp `HOME`, `APPDATA`, `XDG_*` and npm cache. The pack-contents tests run with every `npm test`
(offline). The install tests download the dependencies from the registry (a few hundred MB), so they run only with
`FACTORY_NPM_E2E=1 npx vitest run test/package`; run them before a release.

## No personal data

The repo must never contain local paths, personal emails, user names or private project names. Personal data lives
in `~/.ai-factory`. `test/repo/noPersonalData.test.ts` enforces this; do not weaken it to make a change pass.
Use `acme/shop`-style placeholders in examples and tests.
