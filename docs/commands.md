# Commands

[← Back to the README](../README.md)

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
