# How it works

[← Back to the README](../README.md)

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
- **Discreet.** The diff given to the reviewers keeps the header of sensitive files (`.env` and `.env.*`, key files such as `.key`, `.pem` and `id_rsa`, `credentials`, anything under a `secrets` folder) but never their content, by the same rule as Checkpoint. The same goes for a copy, exact or edited, of one that is in the base or in any commit of the branch. In any other file, only the lines that hold a secret of a sensitive file are withheld; every note names the original. Hunk headers then lose the line of code that git repeats in them, because git may cut it in the middle of a secret. Outside the diff, reviewers read a copy of the committed files with the same content withheld, in `<repo>-worktrees/.review`, removed after each round; it has no dependencies or generated files that git ignores, and a note stands for a file that a partial clone has not downloaded. Limits: an edited copy is recognized by sharing at least half of its lines, and a secret by its shape (long random values, and passwords, keys and tokens assigned by name), so a password that reads like ordinary words, or a secret encoded or split in another form, is shown; `readOnlyPaths` are read as they are; and a codex reviewer can still read any file of your user (see [configuration](configuration.md)).
- **Audited.** Every step appends a JSON line (time, step, model, outcome, cost) to the run's audit file; the dashboard is built from it.
- **Hexagonal.** The core (`src/domain`, `src/application`) knows nothing about GitHub, git or Claude; those are adapters.
