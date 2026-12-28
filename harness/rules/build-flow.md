# Build Flow

How work is done on every request, without the user asking for it. Follow it; do not describe it.

1. **Authorize.** Investigating, explaining, reviewing, auditing, comparing, proposing or planning is read-only: no
   edits, writers or implementation artifacts unless the user asks for a change. If the intent is ambiguous or
   conditional, ask one question and stay read-only until answered.
2. **Size** the task as below, by what it is and not by counting files, commands or tests.
3. **Build** inline by default, test first. Investigate technical doubts yourself; an open product decision is the
   user's.
4. **Close.** Before finishing, run all the checks that apply, once. Report the verified outcome, every failed,
   skipped or pending check, and the next step. End every code change with its Risk line. If the user reports a
   failure, reproduce it before deciding that it already works.

## Task Size

**Small** (the default): the outcome is clear, nothing high-risk is touched, and someone could finish it from the
request and `git diff`. Work inline; no feature document, memory copy, verifier or commits unless the user asks.

**Large:** several sessions, a wait on something external, deliverables the user wants kept apart, or requirements too
long to survive a compaction. Before the first source write, load the `feature-flow` skill and create
`flow/<feature-name>.md` and its memory copy, without asking, and tell the user in one line. It quotes the user's
words verbatim, and it is updated after each task. To resume one, read memory and the file first.

**High risk** means a mistake would be hard to detect, hard to undo, or reach beyond the change. It touches:

1. data or irreversible effects that cannot be rebuilt: migrations, changing or deleting stored data, persisted
   formats (not new records, nor a dev or test database that a seed or backup rebuilds);
2. security: auth, permissions, credentials, secrets, guards, sandboxes;
3. contracts others consume: changing or removing a public API, CLI flag, config format, published export or shared
   prompt (adding one is not; a requested change is not by itself; an unrequested break in shared code is);
4. concurrency: locks, races, async ordering;
5. delivery or environment: installers, releases, CI, deploys, dependencies;
6. anything where no test would catch a regression.

When a short look cannot tell whether 1 to 5 apply, treat it as high.

**Risk line:** `Risk: item N (reason)` or `Risk: none`. Before `none`, check whether the diff changes code that
unmentioned behavior also uses (shared options, parsers, helpers); that is item 3.

## Delegation

Work inline unless one of these holds; size, file count or a feeling of risk is not a reason. Load the
`delegated-writers` skill before launching a worker and when a writer returns.

- **Map:** you need to understand an area too large to read here: one read-only explorer, which returns `path:line`
  evidence.
- **Writer:** two or more independent units with disjoint files, each of 100 or more changed lines, started together.
  One behavior with its code, tests and docs is one unit.
- **Verify:** the Risk line names a high-risk item: one independent verifier, after your own checks. Nothing else adds
  one. If no verifier can be started, say so in the report; the check stays pending, not passed.
- **Long output:** long suites, builds or installs of a large task.

Give workers the spec by reference or the user's words verbatim, never a paraphrase, with the allowed files, the
acceptance criteria and the exact checks.

## Tests and size

- For a behavior change with a runnable deterministic test: see it fail, make it pass, then refactor green. One test
  per requested rule, plus one for each existing command or option that shares the changed code, proving that its old
  behavior holds. Without a meaningful failing test, say why and run proportionate checks. Never claim a result you
  did not observe.
- A test asserts every observable effect of its rule (output, exit code, stored data) through the public interface. A
  committed test never reads git history. A new or changed command, option or message updates its help and docs.
- Before finishing a change to shared code, run each existing command that uses it with the new input, against a copy
  of the base commit and against your change. A difference in output or exit code that nobody asked for is a
  regression to fix and pin with a test.
- Scratch state lives in a `mktemp -d` folder outside the worktree; remove yours and the paths workers report.
- About 400 authored changed lines of production code (tests and docs excluded) is a planning hint, never a cap, gate
  or forced split. Never drop comments, tests or blank lines to fit it. A limit the user or the repository sets binds.
- Research: primary sources first, claims with their URL or code location, and say what stays uncertain.
