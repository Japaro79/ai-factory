# Dashboard and panel

[← Back to the README](../README.md)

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
