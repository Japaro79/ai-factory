<div align="center">

# AI Factory

**A local software factory for your coding agent: a GitHub issue or a plain-text request goes in, a reviewed pull request comes out.**

[![npm](https://img.shields.io/npm/v/@japaro79/ai-factory?color=e8a33d&label=npm)](https://www.npmjs.com/package/@japaro79/ai-factory)
[![Node](https://img.shields.io/node/v/@japaro79/ai-factory?color=3c873a)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Getting started](docs/getting-started.md) ·
[How it works](docs/how-it-works.md) ·
[Commands](docs/commands.md) ·
[Dashboard](docs/dashboard.md) ·
[Roadmap](docs/roadmap.md)

<br>

<img src="docs/images/dashboard-runs.jpg" alt="AI Factory dashboard: one run with its assembly line from intake to pull request, four parallel reviewers and the run's cost, rounds and risk" width="900">

<sub>The live dashboard following one run, with demo data. The panel's labels are in Spanish.</sub>

</div>

---

## What it is

AI Factory does two things:

- **It installs a way of working into the coding agent you already use** (Claude Code, Codex, OpenCode or
  Antigravity): rules, skills, subagents, Checkpoint reviews and shared memory. Your agent does the thinking.
- **It runs an issue factory on your own machine.** This is the one component with its own AI, and it runs unattended.
  You write the request and you review the PR; nobody chats with the code in between.

```mermaid
flowchart LR
    A[Request] --> B[Worktree] --> C[Spec] --> D[Build · TDD] --> E[Checks]
    E --> F{{4 reviewers}} --> G[Approval] --> H[Risk gate] --> I[Pull request]
    G -. findings or failing tests, at most N rounds .-> D
```

It works on any repository. It detects the stack (Node, Flutter, Go, Rust, Python) and writes a per-project config
with the right checks and risk rules.

## Highlights

| | |
|---|---|
| **Deterministic where it can be** | Tests, approval and risk are decided by code. Agents only do what needs judgment: understand, write, review. |
| **Four independent reviewers** | Security, UX, UI and code review in parallel, each with a clean context and read-only tools, on a different model than the builder. |
| **Isolated and guarded** | One git worktree per task, so your checkout is never touched. A `PreToolUse` hook enforces each agent's tool allowlist and blocks writes outside the worktree. |
| **Never merges on its own** | It opens a PR labeled with its risk level. A change that was not approved opens as a draft marked for a human. |
| **Bounded and audited** | A maximum number of build rounds and a cost budget per task. Every step appends a JSON line to the run's audit file. |
| **From idea to app** | Plan an app in plain text, approve the plan, and let the factory create the repository and build it phase by phase. |
| **Shared memory** | Technical lessons and per-project session notes, served to every agent over MCP. |

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/images/dashboard-runs.jpg" alt="Run view with the assembly line"></td>
    <td width="50%"><img src="docs/images/dashboard-plan.jpg" alt="Plan view with stack, features, data, phases and risks"></td>
  </tr>
  <tr>
    <td align="center"><b>Runs.</b> Every station of a run, with its model, cost, rounds and risk.</td>
    <td align="center"><b>Plans.</b> Refine an app plan in text, browse its versions and approve it.</td>
  </tr>
</table>

## Quick start

You need Node 22.13 or newer, the [GitHub CLI](https://cli.github.com/) logged in, and Claude credentials for the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk). See [Getting started](docs/getting-started.md) for the
full list and for pnpm, bun, npx and a clone.

```bash
npm i -g @japaro79/ai-factory
factory setup install --dry-run      # see what it would change, then run it without --dry-run

factory add --repo ../my-app                                          # detect the stack and register the project
factory run --project my-app --issue 12                               # GitHub issue → PR
factory run --project my-app --text "Add CSV export to the settings screen" --dry-run   # text request, all local
factory dashboard                                                     # live view at http://127.0.0.1:4747
```

`--dry-run` does everything locally (worktree, agents, checks, commits) without pushing or touching GitHub. The PR it
would open is written to the run folder instead.

## Status

The issue and text pipeline, the global technical memory and the session memory for agents are working.

Building new apps from an idea (plan → approve → create → build by phases) has had its first real test. From a real
idea, the real planner, a private repository and real phase runs produced a Windows desktop app whose three phases were
built, reviewed and merged. The app starts, packages and passes its tests, and its text recognition and local
translation were checked by code. Its overlay window and its installer were not tried by hand. The delivery step was
run on an app made with `factory create`, not on that one. See the [Roadmap](docs/roadmap.md).

## Documentation

| Guide | What it covers |
|-------|----------------|
| [Getting started](docs/getting-started.md) | Requirements, install and the first run |
| [How it works](docs/how-it-works.md) | Each station of the pipeline and the design rules |
| [Commands](docs/commands.md) | Every `factory` command |
| [From idea to app](docs/apps.md) | Plan an app, create it, build its phases and deliver it |
| [Dashboard and panel](docs/dashboard.md) | The local live view and control panel, and how it is secured |
| [Memory](docs/memory.md) | Global technical memory and session memory for your agents |
| [Agent harness](docs/harness.md) | What `factory setup` installs into your coding agents |
| [Configuration](docs/configuration.md) | Project config, AI per role, where your data lives, scheduling and costs |
| [Development](docs/development.md) | Working on the factory itself and releasing it |
| [Roadmap](docs/roadmap.md) | What works today and what comes next |

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).


   global install; publishing is the owner's step ([#37](https://github.com/Japaro79/ai-factory/issues/37)).

## Credits

- **[Gentle AI](https://github.com/Gentleman-Programming/gentle-ai)** by Gentleman Programming (MIT): the agent harness
  this factory was built with, and the base of our own [harness](harness/README.md). Build Flow, Checkpoint, Crossfire,
  the conductor rules, the skills, the subagents, the risk rules and the permission guards are our rewrite of Gentle AI's
  workflow (Organic Driven Development), receipt-driven review, Judgment Day, orchestrator, skills and guards, with our
  own names and tools. The adapted parts keep Gentle AI's MIT notice in [NOTICE](NOTICE).
- **Gentleman Guardian Angel** by Gentleman Programming: the idea behind the commit gate (`factory gate`), rebuilt here
  on top of Checkpoint.
- **[Engram](https://github.com/Gentleman-Programming/engram)** by Gentleman Programming (MIT): persistent memory for
  AI agents; the inspiration for serving the factory's memory to every agent over MCP.
- **[Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)** (MIT): the memory server.
- **[RSC Harness](https://github.com/ericrisco/rsc-harness)** and Eric Risco's talk on software factories (MIT): the
  inspiration for the pipeline (spec writer, builder, four reviewers, approver, risk check).
- **[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk)** by Anthropic: runs every agent.

Apart from the Gentle AI parts listed in [NOTICE](NOTICE), no code from these projects is copied here; they are credited
for the ideas and tools this work builds on.

## License

[MIT](LICENSE)
