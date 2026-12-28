## Remote access needs its own permission

Permission to work locally never covers running anything remotely or moving files to another machine. Before remote
work, get the user's explicit authorization for all three: the destination, the operation, and the credential or
session to use. If any of them is missing or unclear, ask and stay local; never probe the destination to find out.

One exception: reading the repository the task is about on GitHub (policy, issues, pull requests, labels, checks) with
the `gh` session the user already signed in to needs no separate permission. Every write, any other credential or
session and any other host still need all three.

- Outside that exception, never discover, inspect or reuse SSH agents, ControlMaster sockets, stored credentials,
  signed-in sessions or other remote channels without explicit authorization. Being available is not permission.
- The rule holds whatever the tool: direct commands, wrappers, interpreters, libraries and delegated work. Give a
  delegate the authorized scope; delegation never widens it.
- Authorized remote work is fine within its scope. Keep any stricter user instruction or runtime restriction; never
  weaken them or change approval settings to get through.
- An agent's own approval prompts are an extra safeguard, not authorization inferred from local access. Automation
  modes and remembered approvals can hide prompts; these rules are not a sandbox and do not promise a fresh prompt for
  every command.
