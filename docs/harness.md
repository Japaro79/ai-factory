# Agent harness

[← Back to the README](../README.md)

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
The diffs given to Checkpoint and gate reviewers, corrections included, never hold the content of sensitive files (`.env`
and `.env.*`, private keys and certificates, `credentials`, anything under a `secrets` folder): only the file's header.
The same goes for a copy, exact or edited (it shares at least half of its lines), of one that is in the versions being
compared. In any other file, only the lines that hold a secret of a sensitive file (long random values, and passwords,
keys and tokens assigned by name) are withheld. Every note names the original. Hunk headers then lose the line of
code that git repeats in them, because git may cut it in the middle of a secret. A password that reads like ordinary
words, or a secret encoded or split in another form, is shown, and so is a copy of a file that is not in those versions,
such as a `.env` that git ignores.
Images (png, jpg, jpeg, gif, webp) stay in the list of changes, but the binary content of a real image (a known image
signature and a NUL byte) is left out of the diff. A file only named like one that git would hide is shown as text,
unless its path is sensitive or its name is not valid UTF-8 (the diff then says it was not checked). When only its old or
its new content is a real image, the diff says so and shows the other one whole. A file whose old and new content, real
images aside, pass 1 MiB together, or that does not fit in the 8 MiB shown per diff, is reported as not shown. If
git's output for a change still passes 64 MB, the command stops with exit code 1 (assess a shorter range or smaller
commits); with `--json` it prints `{"error":{"code":"diff_too_large","limitBytes":67108864,"message":"..."}}` on stdout.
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
[harness/README.md](../harness/README.md) for everything it installs.
