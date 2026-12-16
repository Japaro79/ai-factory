# Getting started

[← Back to the README](../README.md)

## Requirements

- Node 22+
- [GitHub CLI](https://cli.github.com/) logged in (`gh auth login`)
- Claude credentials for the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) (a Claude subscription login or an API key)
- Only when a role runs on Codex: the [Codex CLI](https://github.com/openai/codex) on your `PATH`, logged in (`codex login`)
- The toolchain of each project you point it at (Flutter, Go, …) on your `PATH`

## Install

From the npm registry (no clone; Node 22.13 or newer):

```bash
npm i -g @japaro79/ai-factory      # or: pnpm add -g @japaro79/ai-factory / bun add -g @japaro79/ai-factory
factory setup install --dry-run    # see what it would change, then run it without --dry-run
npx @japaro79/ai-factory --help    # or run it once, with nothing installed
```

An npm install updates with `npm i -g @japaro79/ai-factory@latest`; `factory update` only prints that command and
changes nothing. After an upgrade through npm, pnpm, bun or npx, run `factory setup sync` to refresh the files the
harness installed. The package holds the compiled code and the harness assets; the examples below start from a clone
instead, which is how you work on the factory itself.

## Quick start

```bash
git clone <this repo> ai-factory && cd ai-factory
npm install

npx tsx src/cli.ts add --repo ../my-app                 # detect the stack, write ../my-app/.factory/project.json, register it
npx tsx src/cli.ts run --project my-app --issue 12      # GitHub issue → PR
npx tsx src/cli.ts run --project my-app --text "Add CSV export to the settings screen"   # text request → PR
npx tsx src/cli.ts dashboard                            # live view at http://127.0.0.1:4747
```

Review `.factory/project.json` and commit it with your project. Add `--dry-run` to any `run` to do everything locally
(worktree, agents, checks, commits) without pushing, opening PRs or touching GitHub; the PR it would open is written
to the run folder instead.
