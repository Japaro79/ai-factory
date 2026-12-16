# Memory

[← Back to the README](../README.md)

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
- **Tell your agent to use it.** Tools alone are not enough: paste [harness/rules/memory.md](../harness/rules/memory.md)
  into your `~/.claude/CLAUDE.md` (or your agent's equivalent) so it loads context at the start, saves as it works and
  writes a summary at the end.
