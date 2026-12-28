## CodeGraph first for code structure

For structural questions (call flow, dependencies, references, impact, "how does X work"), use the `codegraph_explore`
MCP tool before a broad file search. Its index can be behind the files: confirm what matters in the file itself. If it
is unavailable, has no index or fails, use normal file tools and say why in one line when your result format allows it.

The index belongs to the main session: never create, sync, rebuild or remove one, and never query another workspace's
`.codegraph/`.
