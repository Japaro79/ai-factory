# Harness

The rules, output style, agents and skills that the factory installs into your coding agents (Claude Code, Codex,
OpenCode and Antigravity), so every session works the same way: short answers backed by evidence, the Build Flow
workflow, delegation only for a named reason, Checkpoint reviews and a shared memory.

Based on [Gentle AI](https://github.com/Gentleman-Programming/gentle-ai) (MIT) by Gentleman Programming. These files
are our own rewrite of its ideas, with our own names and the factory's own tools.

## What is here

| Path | What it is |
|------|------------|
| `rules/voice.md` | How to answer: short, evidence first, one question at a time, skills first |
| `rules/memory.md` | When to load, save and search the `ai-factory-memory` notes and lessons (a project is its git `origin` remote as `host/owner/repo`, or the folder name without one; old folder-name notes move to it once, after a backup; see the main README's session memory section) |
| `rules/*.md` | Always loaded into every session (except `agent-basics.md` and `codegraph-agents.md`, which go into the subagents), so they stay within a word budget (checked in `test/harness/rules.test.ts`); situational procedures live in skills the rules point to |
| `rules/conductor.md` | How the main session works: inline first, when to delegate, faithful prompts, finding skills |
| `rules/build-flow.md` | Build Flow: authorize, explore, settle doubts, size, track, build, close; the delegation triggers; test first |
| `rules/remote-access.md` | Remote work needs its own explicit permission |
| `rules/codegraph.md` | Use CodeGraph first for structural questions |
| `rules/codegraph-agents.md` | The same for delegated workers: query only, the index belongs to the main session |
| `output-styles/mentor.md` | The Mentor output style, the default (folded into the voice block for agents without output styles) |
| `output-styles/neutral.md` | The Neutral output style: Mentor's length, evidence and language rules without the persona (`setup install --style neutral`) |

| `rules/checkpoint.md` | When a Checkpoint review or the commit gate applies, and who controls the switch |
| `rules/agent-basics.md` | Artifact language rule appended to every subagent |
| `checkpoint/` | Checkpoint reviewer, lens, challenger and confirmer prompts, and the commit gate prompt (all installed as `check-*` subagents) |
| `skills/` | Skills, with shared references in `skills/_common/` |
| `agents/` | Subagents: `factory-explorer`, `factory-verifier`, `factory-builder`, `crossfire-a`, `crossfire-b`, `crossfire-fixer` (the `check-*` agents are built from `checkpoint/`) |
| `guard/` | Permission guards: sensitive files and destructive commands |
| `opencode/` | The OpenCode plugin that refreshes the skill index |

### Skills

| Skill | Use |
|-------|-----|
| `feature-flow` | Large Build Flow work: the feature document, resuming, per-commit Checkpoint and delivery |
| `delegated-writers` | Hand off and check subagents: edit surfaces, parallel writers, Key Learnings |
| `checkpoint-review` | Run a due Checkpoint review and the commit gate |
| `factory-defect-report` | Decide whether a failure is a factory defect and report it safely |
| `commit-slices` | Plan commits as reviewable slices of behavior |
| `stacked-prs` | Split a large change into stacked or chained PRs |
| `pr-ready` | Prepare a PR under the destination repository's policy |
| `issue-draft` | Create, comment on, label or approve issues safely |
| `review-replies` | Write review comments and replies |
| `root-cause-triage` | Triage issues by root cause, fix clusters at the root |
| `check-defects` | Work a defect fix end to end with Checkpoint |
| `crossfire` | Blind dual adversarial review with bounded fix rounds |
| `clear-docs` | Docs that are quick to scan and review |
| `go-tests` | Go testing patterns |
| `skill-forge`, `skill-tuneup`, `skill-index` | Create, improve and index skills |

Your own preferences (for example commit conventions or your areas of expertise) go in
`~/.ai-factory/harness/personal.md`, never in this folder; they are installed as a `personal` block right after the
voice block.

## Install

```bash
factory setup install --dry-run          # see what would change
factory setup install                    # every agent; or --agent claude-code,codex
factory setup install --style neutral    # response style: mentor (default), neutral or none; stored for sync
factory setup install --preset minimal   # what to install: full (default), minimal or rules; stored for sync
factory setup sync                       # refresh only the agents already installed (after a pull)
factory setup uninstall [--dry-run]      # remove the harness from the agents that have it; or --agent codex
factory setup doctor                     # read-only health check; --json for a machine-readable report
factory setup restore <backup id>        # undo, with an id printed by install, sync or uninstall; one id per run (a second id is refused)
factory config                           # the same install, sync, uninstall, subagent models, Checkpoint switch, projects and doctor in a terminal UI
```

`factory config` (a terminal only) lists the agents with their state and the stored preset and style. Enter on an agent
shows its actions; Enter on an action shows the `--dry-run` output, and only `y` runs it for real, printing the same
backup id and `factory setup restore <id>` line. Tab or `1`-`5` switch screens (Health shows the `setup doctor` lines,
`r` refreshes), arrows or `j`/`k` move, `q` or Esc go back or quit. A `y` pressed before a prompt is on screen is ignored, writes nothing and shows a short hint. Long
output is cut to the terminal height with a `… N more lines` line, so the prompt stays visible. Without a terminal it
prints `factory config needs an interactive terminal; use the factory commands instead.` and exits 1.

The Models screen shows the `agents` map of `~/.ai-factory/harness.json` (see below): every subagent, with its model for
Claude Code, OpenCode and Antigravity, or `default` (Codex has no subagent files, so it takes no model). Left/Right or
`h`/`l` pick the agent; Enter opens an inline editor with the current value selected, so the first key replaces it and
Backspace clears it (Enter previews, Esc cancels, an empty value clears the entry). The
preview shows the old and new value and the file; only `y` saves it, through the same harness.json writer as `--style`
and `--preset`, with a backup and the `factory setup restore <id>` line, and the file ends up as if edited by hand. A harness.json that is not valid JSON, or whose root is not an object, is shown as such
instead of a table of defaults, and a model edit is refused without writing or backing up anything. The same goes for a
harness.json that cannot be read, or whose `agents` is not a map of model strings (reported by kind, never with its
values). Backspace removes a whole character (an emoji too) and control characters are not accepted. Clearing a model
that is already default offers nothing to save. If the file changed between the preview and `y`, nothing is written: a
new preview of the same change is shown and needs its own `y`.
`factory setup sync` applies a saved model to the installed agents; `s` after a save opens its dry run on the Agents
screen. `p` shows the provider and model of each factory role (spec writer, builder, reviewers, lesson writer) of every
registered project, Claude when none is named. That view is read-only: there is no project-config writer yet, so edit
`<role>.provider` and `<role>.model` in the project config file it shows. A config that cannot be loaded is
reported by project, file and kind of problem (cannot be read, not valid JSON, unset variable, not a valid config),
never with text from the file.

The Checkpoint screen shows what `factory check mode status` prints (the effective mode and what decided it) and the
raw value of each switch: the global one in `~/.ai-factory/check.json` and the one of the repository `factory config` was
started in (decided as `factory check` decides it, so a bare repository or the git directory itself counts; the file is `factory-check/mode` in the git directory). Enter on a switch previews it with the
effective mode that would result (an explicit off anywhere wins); only `y` writes it, through the same store functions as
`factory check mode on|off --scope global|repo`, so the files are byte-identical. Unlike the command, the screen takes a
backup of the file first and prints its `factory setup restore <id>` line; that restores the git-directory file too (or
removes it when it did not exist), since a backup records the exact path. `factory check mode` itself still takes no
backup. Outside a git repository only the global switch is offered; without git installed the screen says so. A `check.json` that is not valid JSON (or cannot be
read) is said so on the screen and in the preview before the write replaces it; the write itself stays identical to the
command's, and the backup holds the old file.

The Projects screen lists the registered projects (the registry behind `factory projects`) and, for the selected one,
its config file, repository, target, checks, limits and the AI per role, read through the same config loader. It is
read-only: edit the config file by hand; `factory init --repo <repo> --force` is offered only when the registry
points at the file init writes for that repository (`.factory/project.json`), not for one added with `--config`. Names
and paths with control characters are shown escaped on one line (the roles view of Models too), and the screen cuts its own rows to the terminal (wide
characters count double, long paths wrap), so it keeps its height; `d` and `u` scroll the details when they are cut. Widths are counted per character as Ink does (emoji and
East Asian wide characters take two columns) and the header wraps by whole tabs; the Projects screen is laid out for
terminals of 40 columns or more. A registry or a config
that cannot be read is reported by kind of problem only, never with text from the file, and one broken project does not
hide the others.

`sync` finds the agents that already have the harness by our own markers (an `ai-factory` block in the instruction
file, or our Antigravity rule files) and never installs into a new one.

`--style` (install only) chooses the response style: `mentor` (the default), `neutral` (the same length, evidence and
language rules without the persona: no tone, behavior or teaching sections) or `none` (setup leaves the style alone:
no output style file is written, `outputStyle` is neither set nor removed, and the voice block carries only its base
rules). Claude Code gets `outputStyle` "Mentor" or "Neutral" and `~/.claude/output-styles/<style>.md`; the other agents
get the style's body in their voice block. Install stores the choice as `style` in `~/.ai-factory/harness.json`
(keeping every other key, backed up first), and `install` or `sync` without `--style` use the stored one (mentor when
none is stored). An unknown value is refused before any write, with the valid values listed, and so is `--style` on
any other setup subcommand. Switching between mentor and neutral leaves the previous style file behind until
`uninstall`.

`--preset` (install only) chooses which parts each agent gets:

| Preset | Installs |
|--------|----------|
| `full` (the default) | Everything below: the rule blocks, the style, the memory and Context7 MCP servers, skills, subagents, session hooks and the permission guard |
| `rules` | The rule blocks, the style and the `ai-factory-memory` MCP server; no skills, subagents, hooks, guard or Context7 |
| `minimal` | The `ai-factory-memory` MCP server and the `memory` rule block only: no other block, no voice or personal block, no style |

A block a preset leaves out is simply missing: Antigravity rule files keep their fixed numbers (`minimal` writes only
`ai-factory-03-memory.md`). Install stores the choice as `preset` in `~/.ai-factory/harness.json` like the style, and
`install` or `sync` without `--preset` use the stored one (full when none is stored). An unknown value is refused
before any write, with the valid values listed, and so is `--preset` on any other setup subcommand. When the preset in
use leaves out parts that are installed (after switching from `full` to `minimal`, for example), install and sync
first back them up and remove them with the same logic as `uninstall`: only files and entries that are still ours and
unmodified go, files you changed are listed as `kept modified`, and permission rules stay. `--dry-run` lists what would
be removed (`would remove <file>` or `would remove entries from <file>`). Switching back adds the missing parts; a
block added to an instruction file goes after the blocks already there. With `minimal`, `--style` is stored but not
applied, and a note says so. `uninstall` removes everything of ours whatever the preset, and `doctor` checks each agent
against the stored preset.

The preset is one setting for every agent, so `--preset` together with `--agent` is refused, before anything is
written, when it would change the stored preset (run it without `--agent`); it is accepted when it equals the stored
one (full when none is stored). If removing what a preset leaves out fails partway (a file that is locked, for
example), that agent is reported as `stopped after removing what the preset leaves out` with its backup id and the
`factory setup restore <id>` line, which brings every file back; the other agents carry on.

`uninstall` acts on the same installed agents, backs up every file first, and removes only our content: the
`ai-factory` rule blocks (an instruction file left with nothing else stays as an empty file), and our Antigravity rule
files, skills, subagents, output styles (Mentor and Neutral) and OpenCode plugin while they are still identical to what
install writes, the hooks carrying our commands, the `ai-factory-memory` MCP entry, our OpenCode agents, the Codex TOML
block between `# ai-factory:begin mcp` and `# ai-factory:end mcp`, and `outputStyle` when it is `"Mentor"` or
`"Neutral"`. It never removes
permission rules (nobody can tell who added them) nor files you modified: those are listed as `kept modified`. Context7
entries outside the Codex block stay too. A JSON config with comments or trailing commas is refused for that agent.
For Claude Code it also runs `claude mcp remove --scope user ai-factory-memory` after backing up `~/.claude.json`
(when `claude` is not on PATH it prints that command for you to run).

### The `factory` launcher

`install` and `sync` also put a `factory` command in a folder on PATH, so factory runs from any repository without
`~/.ai-factory/home` or the checkout path. The folder is the first of `~/.local/bin`, `~/AppData/Roaming/npm` (Windows
only) and `~/bin` that is on PATH, or an existing launcher of ours there; when none is on PATH it writes
`~/.local/bin` and prints a line telling you to add it. PATH is never edited. Windows gets `factory.cmd`
(cmd, PowerShell), a small `factory-launcher.mjs` it starts (so a non-ASCII checkout path survives cmd.exe's code
page) and an `sh` `factory` for Git Bash; elsewhere only `factory` (mode 755). They run the checkout's own `tsx` and
`src/cli.ts` (or, from the npm package, its compiled `dist/cli.js`) with Node and pass arguments, working folder and exit code through; `node` is taken from PATH, never from
the working folder. Each file carries an ownership marker with a hash: a file without it (a foreign `factory`) is
reported and left alone without failing the install; one of ours you edited is kept as `kept modified`; one left by
another checkout is rewritten. The step is backed up and undone by `setup restore`, and `--dry-run` writes nothing.
`uninstall` removes the unmodified launcher only once no agent keeps the harness (a retry reaches it if it is all that
is left). `doctor` reports a `launcher` check: ok when `factory` on PATH is our up-to-date launcher, otherwise a
warning with the fix (missing, another checkout, folder not on PATH, shadowed by another file); it never fails.

`doctor` changes nothing. It checks the Node version, the factory's `node_modules`, whether each installed agent is up to
date (a warning points to `sync`), the memory store, the `ai-factory-memory` server in Claude Code (with the
`claude mcp add` command when it is missing) and `git`, `gh` and `codegraph` on PATH. Warnings never fail; any
failure exits 1.

`factory update` keeps the factory checkout itself current. `factory update --check` fetches `origin/main` and only
reports `up to date with origin/main` or `N commit(s) behind origin/main` (with `, M ahead` for local commits).
Without `--check` it refuses a checkout with uncommitted changes or on a branch other than `main`, says
`already up to date` and runs nothing when there is nothing new, and otherwise runs `git pull --ff-only origin main`,
then `npm ci` only when the pull changed `package.json` or `package-lock.json` (otherwise it prints
`dependencies unchanged, skipping npm ci`), then `factory setup sync` as a fresh process so the pulled code does the
sync; the sync's output and exit code are passed through. The first failing step stops the rest and exits 1 with its
error. When `npm ci` fails (on Windows a running factory can hold files in `node_modules` open), close the running
factory processes and run `npm ci` and `factory setup sync` in the checkout by hand.

Install also copies the skills and subagents, registers the `ai-factory-memory` and Context7 MCP servers (Codex,
OpenCode, Antigravity), adds the session hooks (Checkpoint reminder, skill index refresh, local usage log), merges the
permission guard without overriding your own rules, and selects the chosen output style in Claude Code (Mentor unless
`--style` says otherwise).

In Claude Code, `install` and `sync` register `ai-factory-memory` at user scope with `claude mcp add --scope user` when
it is missing and `claude` is on PATH, after backing up `~/.claude.json` (undo with `factory setup restore <id>`).
Without `claude` on PATH they print the command to run by hand; `--dry-run` only prints it. Context7 is not registered
in Claude Code: it may already be a claude.ai connector and would show up twice.

Subagent models can be set per agent in `~/.ai-factory/harness.json`:

```json
{ "agents": { "factory-builder": { "opencode": "openai/gpt-5.5", "claude-code": "opus" } } }
```

Checkpoint reviews and the commit gate call no AI from the factory, so a `checkpoint` entry is no longer read.
`factory check review` prints one task per lens, your agent runs its `check-*` subagents (set their models under
`agents`, like any other subagent), and `factory check capture` validates each JSON result before the outcome is
decided. `factory check review --criteria <file>` adds acceptance criteria (one per line, at most 12 and 4 KB) that
every reviewer answers one by one; an unmet one blocks approval. Each Checkpoint seal (an approved review or correction; gate seals have none) keeps a receipt in the repository's
`factory-check/receipts/` folder, shown by `factory check receipt [<identity or prefix>] [--json]`. The commit gate works the same way: `factory gate review` prints a `check-gate` task for the staged change,
and `factory gate capture` validates its result and seals a passed change. The pre-commit hook only checks that seal;
without one it blocks the commit, unless `.factory/gate.json` sets `"strict": false`, which only warns. The subagents
read only the change file the task names, never the live worktree.

Codex has no subagent files, so `factory setup install` and `factory setup sync` give it no `check-*` or `check-gate`
subagents (and print a line saying so). The Codex session runs each task printed by `factory check review` or
`factory gate review` itself, reading only the change file the task names, and hands the results back with
`factory check capture` or `factory gate capture`.

Each block sits between `<!-- ai-factory:<name> -->` markers in the agent's instruction file (`~/.claude/CLAUDE.md`,
`~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`), and Antigravity gets one always-on rule file per block in
`~/.gemini/config/rules/`. Text outside our markers is never touched, and every file is backed up before it changes.
