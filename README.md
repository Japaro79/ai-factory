# AI Factory

AI Factory installs a way of working into the coding agent you already use (Claude Code, Codex, OpenCode or
Antigravity): rules, skills, subagents, Checkpoint reviews and shared memory. Your agent does the thinking.

The issue factory is the one component that runs its own AI, unattended, on your own machine. Work goes in as a GitHub
issue or a plain-text request; a reviewed pull request comes out. Nobody chats with the code in between: you write the
request and you review the PR.

```
request ─► worktree ─► spec ─► build (TDD) ─► checks ─► 4 reviewers ─► approval ─► risk gate ─► pull request
                                  ▲                                       │
                                  └──────── findings / failing tests ─────┘   (at most N rounds)
```

It works on any repository: it detects the stack (Node, Flutter, Go, Rust, Python) and writes a per-project config
with the right checks and risk rules. A live local dashboard shows every run of every project.

To start, install it and set up your agents (see [Install](#install) for pnpm, bun, npx and a clone):

```bash
npm i -g @japaro79/ai-factory
factory setup install --dry-run    # see what it would change, then run it without --dry-run
```

> **Status.** The issue/text pipeline, the global technical memory and the session memory for agents are working. Building
> new apps from an idea (plan → approve → create → build by phases) has had its first real test: from a real idea, the
> real planner, a private repository and real phase runs produced a Windows desktop app whose three phases were built,
> reviewed and merged. The app starts, packages and passes its tests, and its text recognition and local translation
> were checked by code; its overlay window and its installer were not tried by hand. The delivery step was run on an
> app made with `factory create`, not on that one. See [Roadmap](#roadmap).

## How it works

| Station | Kind | What it does |
|---------|------|--------------|
| Intake | code | Reads a GitHub issue (`gh`), a text request, or a local markdown task. |
| Worktree | code | One isolated git worktree and branch per task, next to the repo: `<repo>-worktrees/factory-<task>`. Your checkout is never touched. |
| Spec | agent | Reads the project's own docs (README, docs, specs) and the code, then writes a testable spec with acceptance criteria into the project. |
| Build | agent | Implements the spec with TDD inside the worktree. Shell access is limited to an allowlist; it never commits or pushes. |
| Checks | code | Runs the project's checks (install, typecheck/analyze, tests). The exit code decides, not the agent. |
| 4 reviewers | agents, in parallel | Security, UX, UI and code, each with a clean context and read-only tools, on a different model than the builder. Findings are `blocker`, `major` or `minor`. |
| Approval | code | Approves only when checks pass, every reviewer answered and no blocker/major finding remains. Otherwise the findings go back to the builder. |
| Risk gate | code | `high` when the change touches risky paths (from the project config), is large, or deletes tests. The spec writer can only *raise* it, through notes flagged `escalate`. |
| Pull request | code | Pushes, opens a PR labeled `factory` + `factory:risk-low|high` (draft + `factory:needs-human` when not approved) and comments on the issue. **Never merges.** |

Design rules:

- **Deterministic where it can be.** Tests, approval and risk are code. Agents only do what needs judgment: understand, write, review.
- **Bounded.** A maximum number of build rounds and an estimated cost budget per task.
- **Guarded.** A `PreToolUse` hook enforces each agent's tool allowlist, rejects command chaining (`;`, `&&`, `|`, `$(...)`, redirection) and any write outside the worktree.
- **Audited.** Every step appends a JSON line (time, step, model, outcome, cost) to the run's audit file; the dashboard is built from it.
- **Hexagonal.** The core (`src/domain`, `src/application`) knows nothing about GitHub, git or Claude; those are adapters.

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

## Commands

```
factory add --repo <path> [--name <name>] [--config <path>]   register a project (writes .factory/project.json unless --config)
factory projects                                              list registered projects
factory init --repo <path> [--force]                          only write <repo>/.factory/project.json
factory run --project <name> --issue <n> [--dry-run]          one GitHub issue
factory run --project <name> --text "<request>" [--dry-run]   one plain-text request
factory run --config <file> --task-file <task.md>             a local markdown task (always a dry run)
factory poll [--project <name>] [--dry-run]                   open issues labeled "factory"; all projects when none is given
factory check-config --project <name>                         print the resolved target, checks and limits
factory deliver --project <name> [--json]                     tests, smoke, README, then (only when green) the installable builds
factory dashboard [--port 4747]                               live runs plus the panel: ideas, plans, projects, phases (see "Dashboard and panel")
factory plan new|revise|approve|show|list                      plan an app in text until you approve it (see "Plan an app")
factory create <plan id> --name <name> --parent <dir> --owner <o> [--run-phases] [--dry-run]   create the app from an approved plan, and with --run-phases build its phases (see "Create the app from an approved plan")
factory mcp                                                   serve the lessons and the session memory over MCP (stdio)
factory memory export [--project <p>] [--file <f>]            notes and lessons as JSON lines, to stdout or a new file
factory memory import --file <f>                              add an export's notes and lessons, skipping those already stored
factory --version                                             print the installed factory version (also -v)
```

`run` and `poll` also start the dashboard in the background unless one is already running (`--no-dashboard` to skip).

## Plan an app

Describe an app in plain text and say where it runs (`pc`, `mobile` or `both`). You never pick the technology: the
planner proposes a justified stack, the screens and features, the data, the phases and the risks. Refine the plan in
text until you approve it; every version is kept. The planner only picks a stack the factory can build (TypeScript +
Node.js, TypeScript + Expo (React Native) or TypeScript + Electron), and `plan approve` refuses a version whose stack
is any other, naming the stack and how to revise it. The plan also carries a delivery proposal (platforms, a smoke
command, and a build command with its artifacts per platform) that you read, with the exact commands, before approving.

```
factory plan new --platform <pc|mobile|both> --text "<idea>" [--dry-run] [--json]   propose plan v1
factory plan revise <id> --text "<feedback>" [--dry-run] [--json]                   add the next version
factory plan approve <id> [--version N]                                             approve the latest (or version N)
factory plan show <id> [--version N] [--json]                                       print a version
factory plan list [--json]                                                          every plan and its status
```

Plans live in `~/.ai-factory/plans/<id>/`: `plan.json` (the whole record) and `v1.md`, `v2.md`, ... (one readable file
per version, never overwritten). An approved plan cannot be revised. The planner is an AI with no tools (`--model`,
default `claude-opus-5-5`; `--effort`, default `high`); `--dry-run` plans offline from a fixed template, with no AI
call, so you can try the whole flow for free.

## Create the app from an approved plan

```
factory create <plan id> --name <name> --parent <dir> --owner <github owner> [--run-phases] [--dry-run] [--json]
```

Only an approved plan can be built. `--parent` is required (the factory never guesses where your projects live) and
`--name` is the folder and repository name: lowercase letters, digits and dashes. It refuses, writing nothing, when the
plan is not approved, the name is invalid or `<parent>/<name>` exists and is not empty. Then, deterministically and with
no AI call, it:

1. writes the scaffold for the plan's stack (TypeScript/Node, Expo/React Native or Electron; any other stack gets only
   a README and a `.gitignore`, because the factory never invents commands it cannot back). The Electron `src/main.cjs`
   prints `<name> ready` to stdout once its first window has loaded, so a delivery smoke can be
   `{ "command": "npm start", "timeoutSeconds": 60, "expectOutput": "<name> ready" }`;
2. writes the docs: `README.md` (with run and test sections), every plan version in `docs/plan/v<N>.md`, one spec per
   phase in `docs/specs/phase-<id>.md`, and `.factory/app.json` (plan id, approved version, platform, stack);
3. writes `.factory/project.json` (the same config `factory init` builds, plus the approved plan's delivery proposal as its `delivery` section when it has one), runs `git init -b main`, makes one commit
   (`chore: scaffold <name> from approved plan v<N>`) and registers the project (a stack without a template has no
   `project.json` and is not registered);
4. unless `--dry-run`, creates a **private** GitHub repository with `gh repo create <owner/>name --private --source <dir> --push`
   (needs `gh` on your PATH, signed in). `--owner` is required, so `project.json` names the real `owner/<name>`
   repository. A name already in the project registry is refused before anything is written.

If the repository step fails, the local project stays and the error says so. Tests never reach GitHub: they run in
temporary folders with a stub `gh`.

**`--run-phases`** goes on to build the phases of the new project in the same process, exactly like
`factory phases run --project <name>` (see "Build the phases"), once the project is created and registered. It is
refused, writing nothing, together with `--dry-run` (a dry run has no repository to open pull requests on). A stack
without a template is not registered, so after creating it the command fails with a clear message instead. The
progress is recorded in `~/.ai-factory/plans/<plan id>/build.json`: `status` (`starting`, `creating`,
`building-phases`, `done`, `failed` or `waiting-human`), `project`, `dir`, `repoUrl`, `error`, `startedAt` and
`updatedAt`. It exits 1 when a phase waits for a human or anything fails.

The dashboard uses it: once a plan is approved, its view shows a "Crear la app" form (name, parent folder and GitHub
owner; the last parent and owner are remembered in the browser) and a "Crear y construir" button. It calls
`POST /api/plans/<id>/build`, which refuses a plan that is not approved or one already building, and starts
`factory create ... --run-phases` in the background. The plan view then shows the current step, the folder and
repository, each phase with its status and PR, and any error, and links to the live runs. While any panel action runs
(plan, revise, approve, build) its message shows a spinner and the elapsed seconds.

`factory create` for a plan whose build record names another live process refuses to start (exit 1, "A build of plan
<id> is already running") and leaves the record as it is; a finished build or a dead process does not block it.

## Build the phases

Once a plan is approved, the factory builds its phases one after another, each through the same pipeline as `run`
(spec, build with TDD, checks, 4 reviewers, approver, risk gate) and each ending in its own pull request.

```
factory phases run --project <name> [--plan <id>]     build the phases in order (plan id from <repo>/.factory/app.json by default)
factory phases status --project <name> [--json]       where each phase is
factory phases resolve --project <name> --phase <id> --decision merge|merged|retry|skip [--answer "<text>"]
```

The merge policy lives in code (`mergeDecision` in `src/domain/phases.ts`), never in an AI. A phase is merged
automatically **only when**: the pull request was opened, the risk is `low`, every check passes, and all 4 reviewers
returned a verdict with no `blocker` and no `major` finding (minor findings never block). On high risk, a rejection,
a failed check, a missing reviewer, a failed merge, or the round or cost limit, the factory stops, saves the phase as
`waiting-human` with the reason and the PR, and waits for you. Nothing after that phase runs until you decide:
`merge` (the factory merges its PR at the commit that was reviewed; "Mergéala" in the panel), `merged` (you merged it
yourself), `retry` (build it again) or `skip`. In the panel, "Ver la PR" shows the waiting phase's pull request
(description, changed files and diff, read through your local `gh`) and warns when its head moved after the review,
so you can decide without leaving the factory. The merge uses
`gh pr merge --merge --match-head-commit <sha>` with the commit the checks and reviewers saw, so a commit pushed
after the review makes the merge fail and the phase wait for you, never merged unreviewed. When a retried phase opens
its new pull request, the factory closes the previous attempt's one with the comment `Superseded by <url>.`
(`gh pr close`, branch kept; best effort, a failure is audited as `phase:superseded` and never fails the phase).

The phase keeps each cause of the stop apart, and the panel's phases view lists them one per line, for example a
question the spec writer escalated. You can answer them: `--answer "<text>"` (or the panel's answer box) goes with
`retry` only. The next run of that phase sends the causes and your answer to the pipeline with the phase's goal and
tasks, and where your answer differs from the plan, it wins. A retry without an answer keeps the earlier one.

When a phase stops, the factory also advises you, so you do not need to work out the answer elsewhere. One AI call with
no tools (Claude Sonnet, capped at $0.50) reads the causes, the phase and the app idea, and returns the decisions you
must make: for each, 2 to 4 options with their tradeoffs and a one-line reason, and the one it recommends. It writes in
the language of the idea. The advice is saved with the phase (`advice` in `phases.json`, shown by
`phases status --json`) and its cost goes to the audit log as `phase:advice`. The advice only informs: you still
decide, and the merge policy stays in code. If the call fails, goes over its cap or takes more than 2 minutes (it is
then aborted), the phase still waits for you with its plain causes and the error is kept as `adviceError`; when asking
again fails, the earlier advice stays and the panel notes the error above it. Any decision, and the next run of the
phase, drops the old advice.

In the panel's phases view, a waiting phase shows the advice under its causes: each decision with its options as
choices, the recommended one marked "(recomendada)". Choosing options fills the answer box, one line per decision, and
you can edit it or write your own before "Repetir con mi respuesta". "Pedir consejo otra vez" asks for new advice with
what the box holds (`POST /api/projects/<name>/phases/<id>/advice`, optional `draft` up to 4000 characters). A decision
you take while the advice is being prepared wins: the late advice is dropped, a re-ask says the phase changed so you
can ask again, and a `phases run` whose stopped phase you decided meanwhile exits 0 and leaves the plan's build record
to the run that your decision started.

The state is kept in `<repo>/.factory/phases.json`. Saving the advice and recording your decision read and write it
under a lock file (`phases.json.lock`), so the panel and a running `phases run` never overwrite each other; a lock left
by a process that died is taken over after 30 seconds. When the app was built from the panel, `phases run` also updates the plan's build record the panel shows. This feature adds no new agent tools.

## Dashboard and panel

`factory dashboard [--port 4747]` serves a local page at `http://127.0.0.1:<port>`. It always shows the live runs of every
registered project (`/api/runs`, unchanged). The same page is also a panel, so you can do without the terminal for these:

- **New idea**: type the app, pick `pc`, `mobile` or `both`, optionally tick dry-run (offline template, no AI call), and read the plan.
- **Plan conversation**: revise the plan with text, browse every earlier version, and press **Approve** when it is right.
- **Projects**: list the registered projects and send a text change request to any of them. It starts `factory run --project <name> --text "<request>"` in the background; follow it in the runs view.
- **Phases**: see the phases of a project and resolve a phase that stopped in `waiting-human` as `merged`, `retry` or `skip`. A decision that leaves phases to build starts `factory phases run --project <name>` in the background, and the plan view follows it.

The panel only ever listens on `127.0.0.1`. Every request must carry a `Host` of `127.0.0.1:<port>` or `localhost:<port>`. Writes
must be `POST` with `Content-Type: application/json`, an `Origin` of the same host and port, and the `x-factory-token`
header, a random token made at each start and served only inside the page (never in a JSON API). Bodies are capped at
32 KB and every input is validated; a refusal is a JSON `{ "error": "..." }` with status 400, 403, 404, 405, 413 or 415.

## Global technical memory

What one project learned the hard way should never cost hours again in another. The factory keeps a memory of
**technical lessons only** (library and platform gotchas, testing pitfalls, recurring bug patterns, tool and store
requirements), never what an app does.

- **Recall.** Before the spec, the factory searches the memory with the task text and the project's stack and gives the
  relevant lessons to the spec writer and the builder as hints.
- **Learn.** When a task needed extra rounds (failing checks, blocker or major findings), a small agent with no tools
  turns those failures into at most two generic lessons and saves them with their source (`project/task`). A
  first-round approval teaches nothing and costs nothing.
- **Storage.** One append-only file the factory owns: `~/.ai-factory/memory/lessons.jsonl`. No external service.
- **Shared with your other agents.** `factory mcp` serves the same memory over MCP with two tools,
  `lessons_search` and `lessons_save`. Register it once and every Claude Code session (or any MCP client) can recall
  the factory's lessons and add its own, which the factory then uses too. `factory setup install` (and `sync`) does
  this for you when `claude` is on PATH; otherwise run:

  ```bash
  claude mcp add --scope user ai-factory-memory -- node <factory>/node_modules/tsx/dist/cli.mjs <factory>/src/cli.ts mcp
  ```
- **Untrusted by design.** Any agent can save lessons, so recalled lessons reach the agents fenced as data (never
  instructions), at most five, each field clipped. `lessons_save` bounds every field and always records the source as
  `mcp`; only the factory writes `project/task` sources. Malformed lines in the store are skipped, never fatal.
- **Never in the way.** Memory errors are audited (`recall`, `lessons` steps) and never fail a task. A `--dry-run`
  reads the memory but never writes to it.

Turn it off per project with `"memory": { "enabled": false }`.

## Session memory for your agents

The same MCP server also gives your agent sessions a memory of each project, so a new Claude Code session picks up
where the last one stopped:

| Tool | What it does |
|------|--------------|
| `memory_save` | Saves a note for the current project: a decision, bug fix, discovery, convention or config change. A `topic` keeps one note up to date. |
| `memory_search` | Full-text search of the notes of this project, another one (`project`) or all of them (`all_projects`). |
| `memory_context` | The last session summary and the most recent notes, for the start of a session or after a compaction. |
| `memory_get` | One note in full, by id. |
| `memory_update` | Corrects one note by id, of any project: only the given `title`, `content`, `type` or `topic` change and the id stays. An empty `topic` clears it; a topic another note of the same project uses is refused, naming that note. |
| `memory_delete` | Deletes one wrong or outdated note by id, of any project; it no longer appears in search, context or get. |
| `session_summary` | Saves what a session did, decided and left pending. |

- **Current project.** The repository's `origin` remote, normalized to `host/owner/repo` (lowercase, no scheme,
  credentials, port or `.git`), so `git@github.com:Acme/Shop.git` and `https://github.com/acme/shop` are both
  `github.com/acme/shop` and every clone and worktree of a repository shares its notes. Without a usable remote it is
  the name of the git root of the folder the session runs in (the folder's own name outside git), lowercased. Every
  tool reports the project it used and also accepts an explicit `project`; an old folder name still finds the notes that were moved to the id and any left under it.
- **One-time migration.** Notes used to be stored under the folder name. The first time a repository with a remote
  opens memory, its folder name's notes move to the new id in one transaction, after a full backup of the store next
  to it (`notes.db.bak-<ISO time with ":" replaced by "-">-<pid>-<8 random hex>`); the first `memory_context` reports the move and the
  backup path once. It runs once per folder name: running it again changes nothing. The backup is checked inside the write lock: if another session changed the rows of either name
  after it was taken it is deleted and retaken (up to 5 times, then the migration fails), and a backup that is not
  used is deleted. If the migration fails, the session keeps the old name (or uses the id when another process
  already finished it) and the first `memory_context` says so. Notes an older build saves under the old name
  afterwards are not moved, because they could belong to another repository with that folder name; they stay under
  the old name and are found when that name is given as `project` (search, context, export), labeled with it. Saves
  never go to the old name. When both names have a note with the same `topic`, the newer note keeps it and the older
  one is kept with `#migrated` appended.
- **Known limit.** Two different repositories cloned into folders with the same name shared notes before this change;
  the first of them to open memory afterwards takes all those notes. The migration message says so; it cannot be
  undone automatically.
- **Storage.** `~/.ai-factory/memory/notes.db`, an SQLite file (Node's built-in `node:sqlite`, no extra dependency)
  with full-text search, safe for several sessions at once.
- **Untrusted by design.** Notes come back fenced as data, like the lessons, and every input is bounded.
- **Export and import.** `factory memory export [--project <p>] [--file <f>]` writes one JSON object per line: every
  note (or one project's; an old folder name finds its migrated id) as
  `{"kind":"note","id":…,"project":…,"topic":…|null,"type":…,"title":…,"content":…,"created_at":…,"updated_at":…}`,
  then every lesson as `{"kind":"lesson",…}` with its stored fields (lessons are global, so `--project` does not
  filter them). Without `--file` it writes to stdout; a `--file` that exists is never overwritten, and a new one is
  owner-only where the platform allows. Counts go to stderr. `factory memory import --file <f>` checks every line
  first: a malformed one stops it with its line number before anything is written, and the notes go in one
  transaction. Notes get new ids and keep their project, topic, type, title, content and timestamps; a note is skipped
  when its project already has its topic, or already had the same title and content. A lesson is skipped when an
  equal one exists (same title ignoring case and surrounding spaces, same problem, fix, stack, tags and source). So
  importing a file twice adds nothing the second time. There is no git sync: notes may hold private data.
- **Tell your agent to use it.** Tools alone are not enough: paste [harness/rules/memory.md](harness/rules/memory.md)
  into your `~/.claude/CLAUDE.md` (or your agent's equivalent) so it loads context at the start, saves as it works and
  writes a summary at the end.

## Agent harness

This is the core of AI Factory. It sets up the coding agents you work with by hand (Claude Code, Codex, OpenCode and
Antigravity) so they follow the same way of working: short evidence-first answers, the **Build Flow** workflow,
delegation only for a named reason, **Checkpoint** reviews of high-risk changes, **Crossfire** dual reviews on request, shared skills and subagents,
and the shared memory.

```bash
factory setup install --dry-run     # see every file it would change
factory setup install               # install for all four agents (or --agent claude-code,codex)
factory setup install --style neutral  # response style: mentor (default), neutral or none; sync keeps it
factory setup install --preset minimal  # full (default), rules (blocks, style, memory MCP) or minimal (memory only); not with --agent unless it equals the stored one
factory setup sync                  # after pulling: refresh only the agents already set up (install and sync also put `factory` on PATH)
factory setup uninstall --dry-run   # see what removing the harness would change (or --agent codex)
factory setup uninstall             # remove only our content; files you modified are kept and listed
factory setup doctor                # read-only health check of the setup, with the factory version (exit 1 on a failure)
factory setup restore <backup id>   # undo one install, sync or uninstall; one id per run, so run it once per id printed
factory config                      # terminal UI: agents (install, sync, uninstall, dry run first), models, Checkpoint, projects and health
factory update --check              # read-only: how many commits this checkout is behind origin/main
factory update                      # on a clean main: git pull --ff-only, npm ci if deps changed, setup sync
```

**Gate** checks what you are about to commit against the repository's own rules (its `AGENTS.md`, or the file set in
`.factory/gate.json`). Turn it on per repository with `factory gate init`, which adds a pre-commit hook and keeps any
hook you already had. No AI is called by the factory: before committing, your agent runs `factory gate review`, gives
the printed task to its installed `check-gate` subagent and hands the JSON result back with
`factory gate capture --file <result.json>`, which seals a passed staged change. The hook (`factory gate run`) only
checks that exactly the staged change has that seal. Without one (for example, a commit you make from the terminal) it
blocks the commit and says how to get a seal; set `"strict": false` in `.factory/gate.json` to only warn instead.
`git commit --no-verify` skips every hook once. The issue factory's own commits skip only the gate: the factory reviews its work
itself and ends in a pull request that the repository's checks review again.

Checkpoint is also a command you can run yourself: `factory check assess` rates the current change, and
`factory check review --lenses security,proof --reason "..." --consent yes` freezes it and prints one task per lens.
The command calls no AI: your agent runs its installed `check-*` subagents on those tasks, hands each JSON result back
with `factory check capture --lens <lens> --file <result.json>`, and the command validates them and decides the
outcome (`approved` and sealed, `correction_required` or `needs_decision`). A challenger round
(`capture --challenge`) and the confirmation of the one correction (`factory check confirm`, then
`capture --confirm`) work the same way. Add `--criteria <file>` to `review` with a few acceptance criteria, one per
line (for example the `S#` lines of a feature document; at most 12 lines and 4 KB): every reviewer then answers each
one with met, not met or unproven, and an unmet criterion blocks approval. Every Checkpoint seal (an approved review or correction) keeps a receipt;
`factory check receipt [<identity or prefix>] [--json]` shows what it covered, the latest one without an id.
Each worktree keeps its own review in progress under the git directory, guarded by a lock that waits for a running
command and is taken over only when abandoned. A review or correction an older version left in the shared
`factory-check/pending.json` or `open.json` is not read or migrated (it names no worktree): the "no review waiting"
message says so, and you run `factory check review` again and delete those files. See
[harness/README.md](harness/README.md) for everything it installs.

## Where your data lives

The repository holds only the factory. Everything about *your* projects stays on your machine:

| What | Where |
|------|-------|
| Project registry | `~/.ai-factory/projects.json` |
| Config of a project that has its own | `<repo>/.factory/project.json` (commit it with the project) |
| Config kept outside a repo | anywhere, e.g. `~/.ai-factory/projects/<name>.json`, registered with `add --config` |
| Run history | `<repo>/.factory/runs/` (add it to that repo's `.gitignore`), or `~/.ai-factory/runs/<name>/` for configs kept outside |
| Spec of each task | `<repo>/flow/factory-<task id>.md`, committed in the task's PR |
| Global technical memory | `~/.ai-factory/memory/lessons.jsonl` (served to other agents by `factory mcp`) |
| Session memory of each project | `~/.ai-factory/memory/notes.db` (served by `factory mcp`) |
| Location of this checkout (for launchers) | `~/.ai-factory/home` |
| Your own rules for the harness | `~/.ai-factory/harness/personal.md` |
| Harness settings (models per subagent, response style, preset) | `~/.ai-factory/harness.json` |
| Backups taken before every `setup install` write | `~/.ai-factory/backups/<id>/` |
| Checkpoint switch (global) | `~/.ai-factory/check.json`; per repository and seals in `<repo>/.git/factory-check/` |
| Skill index of a project | `<repo>/.factory/skills.md` |
| Local usage log | `~/.ai-factory/usage.jsonl` |

## Deliver an app

`factory deliver --project <name> [--json]` is a deterministic delivery step (no AI, no new agent tools). It runs, in order:

1. the project's `checks.commands` (the tests);
2. the smoke check, `delivery.smoke` (never guessed: with none configured this step fails with `no smoke command configured in delivery.smoke`);
3. a runnable README: a heading about running, starting, getting started, usage or installing that holds a fenced code block;
4. only when all three are green, the build of each platform in `delivery.platforms`, checking that every listed artifact exists afterwards.

A platform without a build command is recorded as `skipped: no build command for <platform>`. Every step, its result and the absolute artifact paths go to the project's runs folder as `delivery-<timestamp>.jsonl`, so the dashboard shows it. Exit code 0 only when delivered.

```json
"delivery": {
  "platforms": ["android", "windows"],
  "smoke": { "command": "node app.js", "timeoutSeconds": 60, "expectOutput": "listening on \d+" },
  "readme": { "path": "README.md" },
  "builds": { "web": { "command": "npm run build", "artifacts": ["dist/index.html"] } }
}
```

`expectOutput` is a regex: the smoke command may keep running, and succeeds once its output matches (then it is stopped). `platforms` accepts `windows`, `android`, `ios`, `linux`, `macos`, `web`. Stack defaults apply when `target.stack` is `flutter` (android: `flutter build apk --release`, windows: `flutter build windows --release`); an explicit build for a platform wins. A project without `delivery` behaves as before. An app created from a plan already has this section when the plan you approved proposed one; edit it by hand in `.factory/project.json` whenever a command or an artifact changes.

## Project config

`factory add` / `init` infer it from the repo; every field can be edited:

- `target`: GitHub repo, base branch, `stack`, `brain` (docs the agents must read first), `readOnlyPaths` (e.g. package caches agents may read, never write).
- `memory`: `enabled`, `lessonWriter` (model of the agent that writes lessons).
- `provider` on any role's settings: which AI runs it; see [Choosing the AI per role](#choosing-the-ai-per-role).
- `checks.commands`: what must exit 0 after every build round.
- `specWriter`, `builder`, `reviewers.*`: model, effort and turn limit per role; `builder.allowedBash` is the shell allowlist (the builder also always has a guarded `git rm <relative paths>` to delete files: plain paths of letters, digits and `. _ / @ + = -` only, no flags beyond separate `-r -f -q`, never `.git` or `.factory`).
- `limits`: `maxRounds`, `maxCostUsd` (estimated, at API list prices). Once the spend passes `maxCostUsd` the factory starts no more paid work (build, review or lessons); a step that crosses it still delivers its pull request, which says the limit was passed (a draft needing a human unless the reviews approved). A spec that crosses it fails the run.
- `risk`: `highRiskPaths` (glob + reason), `maxLowRiskChangedLines` (lock files such as `package-lock.json` do not count toward it), `testPathPatterns`.

A full example: [examples/project.json](examples/project.json).

### Choosing the AI per role

Every role runs on Claude unless its settings name another `provider`. The spec writer, the reviewers and the lesson writer can run on
[Codex](https://github.com/openai/codex) instead (`"provider": "codex"`, with an optional `model`; without one, codex
uses its default for your account). The factory ignores your own `~/.codex/config.toml`, so a model or profile set there
for interactive use never changes what the factory runs; set a `model` here only if your account can use it:

```json
"reviewers": {
  "security": { "provider": "codex", "allowUnconfinedReads": true },
  "ux": { "model": "claude-sonnet-5-5", "effort": "medium", "maxTurns": 20 },
  "ui": { "model": "claude-sonnet-5-5", "effort": "medium", "maxTurns": 20 },
  "code": { "provider": "codex", "allowUnconfinedReads": true }
},
"memory": { "lessonWriter": { "provider": "codex", "allowUnconfinedReads": true } },
"specWriter": { "provider": "codex", "allowUnconfinedReads": true }
```

Why: a reviewer built on the same model as the builder shares its blind spots and tends to miss what the builder
missed. A reviewer from another model judges the change with different eyes, and its findings come back in the same
structured format.

- Codex runs the spec writer, the reviewers and the lesson writer; the builder stays on Claude. Codex on `builder` is
  refused when the config loads.
- Codex roles run `codex exec` with a read-only sandbox, never through a shell, and get the same prompt and answer
  schema as the Claude ones. A malformed answer is retried once; after that the reviewer counts as failed. So does any
  other failure to run codex (a timeout, codex gone after the check, an argument Windows cannot pass safely).
- On a timeout (30 minutes per session) the factory stops that codex process and rejects at once, so a hung codex cannot
  hold a run or the poll lock. On Windows it ends the whole tree with `taskkill /T /F` on that one process id (never by
  name; the direct child is killed if taskkill fails). Elsewhere it sends SIGTERM, which codex's launcher forwards to
  the native program, and SIGKILL to the direct child after 2 seconds; a process that neither exits nor forwards the
  signal can outlive the run.
- `effort` is passed to codex as its reasoning effort. `maxTurns` has no codex equivalent: the config refuses it on a
  codex role instead of ignoring it.
- **Codex reads are not confined, so every codex role must opt in.** `--sandbox read-only` stops codex writing; it does
  not stop it reading any file of your user, and `readOnlyPaths` is not applied to it (it is to the Claude roles).
  Codex's per-path read rules need its elevated Windows sandbox, which the factory does not set up. A codex role runs
  only with `"allowUnconfinedReads": true` in its own settings; without it the config is refused, naming the role
  (`poll` skips that project and continues). The setting is refused on Claude roles. **Breaking:** an existing codex
  config must add it. Do not opt in on a machine whose files must stay private from the issues and patches it reviews.
- Before `run` or `poll` starts, the factory checks that `codex` is on `PATH` and logged in (`codex login status`).
  If not, nothing starts, and the message names the roles and the fix (`npm i -g @openai/codex`, `codex login`).
- Codex reports no price, so its calls add nothing to the estimated cost or the per-task budget.

## Running on a schedule (Windows)

`scripts/schedule.ps1` registers a Task Scheduler job that runs `factory poll` hidden every N minutes, as your user,
while you are logged on. A machine-wide lock skips a trigger while the previous poll is still working.

```powershell
.\scripts\schedule.ps1 -Minutes 15
.\scripts\schedule.ps1 -Remove
```

## Costs

Each agent call reports an estimated cost at API list prices; the per-task budget uses that estimate. With a Claude
subscription login the runs consume your plan's usage instead of being billed per token. A small change typically
takes one round and a few minutes.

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
[Releases in CONTRIBUTING.md](CONTRIBUTING.md#releases).

## Roadmap

1. ~~**Global technical memory**~~: done, see [Global technical memory](#global-technical-memory).
2. ~~**Planner**~~: done, see [Plan an app](#plan-an-app).
3. ~~**Project creation**~~: done, see [Create the app from an approved plan](#create-the-app-from-an-approved-plan).
4. ~~**Phase runner**~~: done, see [Build the phases](#build-the-phases).
5. ~~**Factory app**~~: done, see [Dashboard and panel](#dashboard-and-panel).
6. ~~**Delivery**~~: done, see [Deliver an app](#deliver-an-app).
7. ~~**First real app end to end**~~: done. From a real idea, the real planner, a private repo and real phase runs
   built, reviewed and merged the three phases of a Windows desktop app, and the factory defects found on the way were
   fixed. The plan now carries the delivery proposal that `factory create` writes into the project
   ([#146](https://github.com/Japaro79/ai-factory/issues/146), [#150](https://github.com/Japaro79/ai-factory/issues/150)),
   and `factory deliver` was run on an app made with `factory create` (Electron, Windows): tests, smoke check, README,
   build and artifact check behaved as documented. The Electron scaffold had no honest smoke command; it now prints
   `<name> ready` once its window has loaded ([#154](https://github.com/Japaro79/ai-factory/issues/154)). Known limits
   of that test:
   - the delivery section was written by hand, because an offline plan (`--dry-run`) proposes none; a delivery proposed
     by the real planner has not been run;
   - the first app's overlay window and installer were not tried by hand.
8. **npm**: publish `@japaro79/ai-factory` to the registry. The package is verified with `npm pack` and an isolated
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
