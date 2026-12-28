## CodeGraph first for code structure

For structural questions (architecture, call flow, dependencies, references, impact, "how does X work"), use the
`codegraph_explore` MCP tool before a broad file search; without it, the read-only `codegraph` CLI.

- The working directory, or a repository the task already chose, is the project only when it is itself a git root;
  otherwise use normal file tools. Never use or initialize an enclosing repository, and never run `git init` for this.
- If that project has no `.codegraph/`, run `factory codegraph init --cwd <root>` once, without asking; never in the
  home, temp or non-project folders.
- Run `codegraph sync -q <root>` before CLI reads, after edits, and when results look stale. If CodeGraph is missing,
  has no index or fails, use normal file tools and say why in one line.
- Never run or suggest `codegraph uninit`, `install`, `uninstall` or `upgrade`; `codegraph index` only recovers a
  corrupted index.
- Worktrees that may need CodeGraph go in `<repo-parent>/<repo-name>-worktrees/<name>`, never under a temp folder,
  each with its own index.
