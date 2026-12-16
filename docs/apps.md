# From idea to app

[← Back to the README](../README.md)

## Plan an app

Describe an app in plain text and say where it runs (`pc`, `mobile` or `both`). You never pick the technology: the
planner proposes a justified stack, the screens and features, the data, the phases and the risks. Refine the plan in
text until you approve it; every version is kept. The planner only picks a stack the factory can build (TypeScript +
Node.js, TypeScript + Expo (React Native) or TypeScript + Electron), and `plan approve` refuses a version whose stack
is any other, naming the stack and how to revise it. The plan also carries a delivery proposal (platforms, a smoke
command, and a build command with its artifacts per platform) that you read, with the exact commands, before approving.

```
factory plan new --platform <pc|mobile|both> --text "<idea>" [--dry-run] [--json]   propose plan v1
factory plan revise <id> --text "<feedback>" [--dry-run] [--json]                   add the next version
factory plan approve <id> [--version N]                                             approve the latest (or version N)
factory plan show <id> [--version N] [--json]                                       print a version
factory plan list [--json]                                                          every plan and its status
```

Plans live in `~/.ai-factory/plans/<id>/`: `plan.json` (the whole record) and `v1.md`, `v2.md`, ... (one readable file
per version, never overwritten). An approved plan cannot be revised. The planner is an AI with no tools (`--model`,
default `claude-opus-5-5`; `--effort`, default `high`); `--dry-run` plans offline from a fixed template, with no AI
call, so you can try the whole flow for free.

## Create the app from an approved plan

```
factory create <plan id> --name <name> --parent <dir> --owner <github owner> [--run-phases] [--dry-run] [--json]
```

Only an approved plan can be built. `--parent` is required (the factory never guesses where your projects live) and
`--name` is the folder and repository name: lowercase letters, digits and dashes. It refuses, writing nothing, when the
plan is not approved, the name is invalid or `<parent>/<name>` exists and is not empty. Then, deterministically and with
no AI call, it:

1. writes the scaffold for the plan's stack (TypeScript/Node, Expo/React Native or Electron; any other stack gets only
   a README and a `.gitignore`, because the factory never invents commands it cannot back). The Electron `src/main.cjs`
   prints `<name> ready` to stdout once its first window has loaded, so a delivery smoke can be
   `{ "command": "npm start", "timeoutSeconds": 60, "expectOutput": "<name> ready" }`;
2. writes the docs: `README.md` (with run and test sections), every plan version in `docs/plan/v<N>.md`, one spec per
   phase in `docs/specs/phase-<id>.md`, and `.factory/app.json` (plan id, approved version, platform, stack);
3. writes `.factory/project.json` (the same config `factory init` builds, plus the approved plan's delivery proposal as its `delivery` section when it has one), runs `git init -b main`, makes one commit
   (`chore: scaffold <name> from approved plan v<N>`) and registers the project (a stack without a template has no
   `project.json` and is not registered);
4. unless `--dry-run`, creates a **private** GitHub repository with `gh repo create <owner/>name --private --source <dir> --push`
   (needs `gh` on your PATH, signed in). `--owner` is required, so `project.json` names the real `owner/<name>`
   repository. A name already in the project registry is refused before anything is written.

If the repository step fails, the local project stays and the error says so. Tests never reach GitHub: they run in
temporary folders with a stub `gh`.

**`--run-phases`** goes on to build the phases of the new project in the same process, exactly like
`factory phases run --project <name>` (see "Build the phases"), once the project is created and registered. It is
refused, writing nothing, together with `--dry-run` (a dry run has no repository to open pull requests on). A stack
without a template is not registered, so after creating it the command fails with a clear message instead. The
progress is recorded in `~/.ai-factory/plans/<plan id>/build.json`: `status` (`starting`, `creating`,
`building-phases`, `done`, `failed` or `waiting-human`), `project`, `dir`, `repoUrl`, `error`, `startedAt` and
`updatedAt`. It exits 1 when a phase waits for a human or anything fails.

The dashboard uses it: once a plan is approved, its view shows a "Crear la app" form (name, parent folder and GitHub
owner; the last parent and owner are remembered in the browser) and a "Crear y construir" button. It calls
`POST /api/plans/<id>/build`, which refuses a plan that is not approved or one already building, and starts
`factory create ... --run-phases` in the background. The plan view then shows the current step, the folder and
repository, each phase with its status and PR, and any error, and links to the live runs. While any panel action runs
(plan, revise, approve, build) its message shows a spinner and the elapsed seconds.

`factory create` for a plan whose build record names another live process refuses to start (exit 1, "A build of plan
<id> is already running") and leaves the record as it is; a finished build or a dead process does not block it.

## Build the phases

Once a plan is approved, the factory builds its phases one after another, each through the same pipeline as `run`
(spec, build with TDD, checks, 4 reviewers, approver, risk gate) and each ending in its own pull request.

```
factory phases run --project <name> [--plan <id>]     build the phases in order (plan id from <repo>/.factory/app.json by default)
factory phases status --project <name> [--json]       where each phase is
factory phases resolve --project <name> --phase <id> --decision merge|merged|retry|skip [--answer "<text>"]
```

The merge policy lives in code (`mergeDecision` in `src/domain/phases.ts`), never in an AI. A phase is merged
automatically **only when**: the pull request was opened, the risk is `low`, every check passes, and all 4 reviewers
returned a verdict with no `blocker` and no `major` finding (minor findings never block). On high risk, a rejection,
a failed check, a missing reviewer, a failed merge, or the round or cost limit, the factory stops, saves the phase as
`waiting-human` with the reason and the PR, and waits for you. Nothing after that phase runs until you decide:
`merge` (the factory merges its PR at the commit that was reviewed; "Mergéala" in the panel), `merged` (you merged it
yourself), `retry` (build it again) or `skip`. In the panel, "Ver la PR" shows the waiting phase's pull request
(description, changed files and diff, read through your local `gh`) and warns when its head moved after the review,
so you can decide without leaving the factory. The merge uses
`gh pr merge --merge --match-head-commit <sha>` with the commit the checks and reviewers saw, so a commit pushed
after the review makes the merge fail and the phase wait for you, never merged unreviewed. When a retried phase opens
its new pull request, the factory closes the previous attempt's one with the comment `Superseded by <url>.`
(`gh pr close`, branch kept; best effort, a failure is audited as `phase:superseded` and never fails the phase).

The phase keeps each cause of the stop apart, and the panel's phases view lists them one per line, for example a
question the spec writer escalated. You can answer them: `--answer "<text>"` (or the panel's answer box) goes with
`retry` only. The next run of that phase sends the causes and your answer to the pipeline with the phase's goal and
tasks, and where your answer differs from the plan, it wins. A retry without an answer keeps the earlier one.

When a phase stops, the factory also advises you, so you do not need to work out the answer elsewhere. One AI call with
no tools (Claude Sonnet, capped at $0.50) reads the causes, the phase and the app idea, and returns the decisions you
must make: for each, 2 to 4 options with their tradeoffs and a one-line reason, and the one it recommends. It writes in
the language of the idea. The advice is saved with the phase (`advice` in `phases.json`, shown by
`phases status --json`) and its cost goes to the audit log as `phase:advice`. The advice only informs: you still
decide, and the merge policy stays in code. If the call fails, goes over its cap or takes more than 2 minutes (it is
then aborted), the phase still waits for you with its plain causes and the error is kept as `adviceError`; when asking
again fails, the earlier advice stays and the panel notes the error above it. Any decision, and the next run of the
phase, drops the old advice.

In the panel's phases view, a waiting phase shows the advice under its causes: each decision with its options as
choices, the recommended one marked "(recomendada)". Choosing options fills the answer box, one line per decision, and
you can edit it or write your own before "Repetir con mi respuesta". "Pedir consejo otra vez" asks for new advice with
what the box holds (`POST /api/projects/<name>/phases/<id>/advice`, optional `draft` up to 4000 characters). A decision
you take while the advice is being prepared wins: the late advice is dropped, a re-ask says the phase changed so you
can ask again, and a `phases run` whose stopped phase you decided meanwhile exits 0 and leaves the plan's build record
to the run that your decision started.

The state is kept in `<repo>/.factory/phases.json`. Saving the advice and recording your decision read and write it
under a lock file (`phases.json.lock`), so the panel and a running `phases run` never overwrite each other; a lock left
by a process that died is taken over after 30 seconds. When the app was built from the panel, `phases run` also updates the plan's build record the panel shows. This feature adds no new agent tools.

## Deliver an app

`factory deliver --project <name> [--json]` is a deterministic delivery step (no AI, no new agent tools). It runs, in order:

1. the project's `checks.commands` (the tests);
2. the smoke check, `delivery.smoke` (never guessed: with none configured this step fails with `no smoke command configured in delivery.smoke`);
3. a runnable README: a heading about running, starting, getting started, usage or installing that holds a fenced code block;
4. only when all three are green, the build of each platform in `delivery.platforms`, checking that every listed artifact exists afterwards.

A platform without a build command is recorded as `skipped: no build command for <platform>`. Every step, its result and the absolute artifact paths go to the project's runs folder as `delivery-<timestamp>.jsonl`, so the dashboard shows it. Exit code 0 only when delivered.

```json
"delivery": {
  "platforms": ["android", "windows"],
  "smoke": { "command": "node app.js", "timeoutSeconds": 60, "expectOutput": "listening on \d+" },
  "readme": { "path": "README.md" },
  "builds": { "web": { "command": "npm run build", "artifacts": ["dist/index.html"] } }
}
```

`expectOutput` is a regex: the smoke command may keep running, and succeeds once its output matches (then it is stopped). `platforms` accepts `windows`, `android`, `ios`, `linux`, `macos`, `web`. Stack defaults apply when `target.stack` is `flutter` (android: `flutter build apk --release`, windows: `flutter build windows --release`); an explicit build for a platform wins. A project without `delivery` behaves as before. An app created from a plan already has this section when the plan you approved proposed one; edit it by hand in `.factory/project.json` whenever a command or an artifact changes.
