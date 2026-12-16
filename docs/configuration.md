# Configuration

[← Back to the README](../README.md)

## Project config

`factory add` / `init` infer it from the repo; every field can be edited:

- `target`: GitHub repo, base branch, `stack`, `brain` (docs the agents must read first), `readOnlyPaths` (e.g. package caches agents may read, never write).
- `memory`: `enabled`, `lessonWriter` (model of the agent that writes lessons).
- `provider` on any role's settings: which AI runs it; see [Choosing the AI per role](#choosing-the-ai-per-role).
- `checks.commands`: what must exit 0 after every build round.
- `specWriter`, `builder`, `reviewers.*`: model, effort and turn limit per role; `builder.allowedBash` is the shell allowlist (the builder also always has a guarded `git rm <relative paths>` to delete files: plain paths of letters, digits and `. _ / @ + = -` only, no flags beyond separate `-r -f -q`, never `.git` or `.factory`).
- `limits`: `maxRounds`, `maxCostUsd` (estimated, at API list prices). Once the spend passes `maxCostUsd` the factory starts no more paid work (build, review or lessons); a step that crosses it still delivers its pull request, which says the limit was passed (a draft needing a human unless the reviews approved). A spec that crosses it fails the run.
- `risk`: `highRiskPaths` (glob + reason), `maxLowRiskChangedLines` (lock files such as `package-lock.json` do not count toward it), `testPathPatterns`.

A full example: [examples/project.json](../examples/project.json).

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
