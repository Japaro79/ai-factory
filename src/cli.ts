#!/usr/bin/env -S npx tsx
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { JsonlMemory } from "./adapters/memory.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMemoryServer, type MemoryServerOptions } from "./mcp/memoryServer.ts";
import { acquireLock } from "./adapters/pollLock.ts";
import { initProject } from "./adapters/projectInit.ts";
import { FACTORY_HOME, ProjectRegistry, runsDirFor } from "./adapters/projectRegistry.ts";
import { ensureDashboard, systemDashboardDeps } from "./adapters/dashboardLauncher.ts";
import { runTask, type FactoryDeps, type FactorySettings } from "./application/runTask.ts";
import { loadConfig, ProviderSettingsRefused } from "./config.ts";
import { startDashboard } from "./dashboard/server.ts";

const usageText = (version: string | undefined): string => `AI Factory${version ? ` v${version}` : ""}

Usage:
  factory --version | -v                      Print the installed factory version.
  factory run --issue <number> [--dry-run]    Process one GitHub issue end to end.
  factory run --text "<request>" [--dry-run]  Process a change written in plain text; ends in a PR that quotes it.
  factory run --task-file <file.md>           Process a local task (implies --dry-run). First "# " heading is the title.
  factory poll [--dry-run]                    Process every open issue labeled for the factory, oldest first.
  factory check-config                        Validate the config and print the resolved target.
  factory init --repo <path> [--force]        Detect a repo's stack and write <repo>/.factory/project.json.
  factory add --repo <path> [--name <name>]   Init the repo if needed and register it as a factory project.
              [--config <path>]               Register with an existing config instead of writing one into the repo.
  factory projects                            List the registered projects.
  factory deliver --project <name> [--json]   Deliver an app: tests, smoke check and README must all be green before
                                              the configured installable builds run. Audited; exit 0 only when delivered.
  factory dashboard [--port 4747]             Live local view of every project's runs, plus a panel to plan ideas, request
                                              changes and resolve stopped phases (127.0.0.1 only, token-protected).
  factory setup install [--agent a,b] [--dry-run]  Install the harness (rules, skills, agents, MCP, hooks, guard) into
                                              Claude Code, Codex, OpenCode and Antigravity, backing up every file.
              [--style mentor|neutral|none]   Response style (default mentor; none leaves yours alone). Stored, so
                                              sync and later installs keep it.
              [--preset full|minimal|rules]   What to install (default full): minimal is the memory MCP and its rule
                                              block; rules adds every rule block and the style. Stored, so sync keeps
                                              it; switching removes what the new one leaves out, after a backup.
                                              Applies to every agent: with --agent it is only accepted when it
                                              equals the stored preset.
  factory setup sync [--agent a,b] [--dry-run]  Refresh the harness only where it is already installed, after pulling
                                              factory changes; never installs into a new agent.
                                              Install and sync also put a factory launcher in a PATH folder.
  factory setup uninstall [--agent a,b] [--dry-run]  Remove only our content from the agents that have the harness;
                                              keeps permission rules and lists the files you modified.
                                              Removes the launcher when no agent keeps the harness.
  factory setup doctor [--agent a,b] [--json]  Read-only health check: factory version, Node, dependencies,
                                              each agent up to date, memory store, memory MCP in Claude Code, the
                                              factory launcher on PATH, git/gh/codegraph. Exit 1 on fail.
  factory setup restore <backup id>           Undo a setup install, sync or uninstall from its backup (one id per run).
  factory update [--check]                    Update this factory checkout: on a clean main, git pull --ff-only, npm ci
                                              (only when package.json or the lockfile changed), then setup sync.
                                              Installed from npm: prints the npm command to update and changes nothing.
                                              --check only reports commits behind origin/main.
  factory skills index [--cwd <dir>] [--quiet] [--no-gitignore]  Write .factory/skills.md, the index of installed skills.
  factory codegraph init --cwd <project root>  Initialize CodeGraph in exactly that git root (never home or temp).
  factory gate init|review|capture|run         Commit gate: your agent's check-gate subagent checks the staged files
                                              against the repo rules (AGENTS.md) and seals them; the pre-commit hook
                                              only checks the seal (no AI call). Run "factory gate" for its options.
  factory create <plan id> --name <name> --parent <dir> --owner <github owner> [--run-phases] [--dry-run] [--json]
                                              Create the app from an approved plan: folder, scaffold, git, docs, registry
                                              and (without --dry-run) a private GitHub repository with the first push.
                                              --run-phases then builds its phases (like "phases run"), recording the
                                              progress in the plan folder (build.json); refused with --dry-run.
  factory plan new|revise|approve|show|list   Plan an app in text: describe the idea and the platform (pc, mobile or both);
                                              the factory proposes the stack, features, data and phases, and you refine
                                              the plan until you approve it. Every version is kept. Run "factory plan".
              [--dry-run]                     Plan offline with a fixed template, no AI call.
              [--model <m>] [--effort <e>]    The planner AI (default claude-opus-5-5, effort high).
  factory phases run|status|resolve --project <name>  Build the phases of an approved plan, one PR each. A phase is merged
                                              only when risk is low, the checks pass and the 4 reviewers approve
                                              with no blocker or major finding; otherwise it stops and waits for you.
              [--plan <id>]                   The plan (default: the one in <repo>/.factory/app.json).
              [--phase <id> --decision merge|merged|retry|skip]  For resolve: your decision on a waiting phase (merge: the
                                              factory merges its PR at the reviewed commit).
              [--answer "<text>"]             With retry: your answer to why the phase stopped; its next run follows it.
  factory usage [record --agent <a> --event <e>]  Show (or record) the local usage log; nothing leaves the machine.
  factory check assess|review|capture|confirm|receipt|mode|hook  Checkpoint: review a change at the depth its
                                              risk calls for, with the agent's own check-* subagents (no AI call
                                              here). Run "factory check" for its options.
  factory config                              Terminal UI over the factory settings: agents (install, sync, uninstall,
                                              each previewed as a dry run first), subagent models, the AI per role
                                              (read-only), the Checkpoint switch (global or repository, previewed
                                              first), the registered projects (read-only) and health. Needs a terminal.
  factory mcp                                 Serve the lessons and per-project session memory over MCP (stdio).
  factory memory export [--project <p>] [--file <f>]  Write the notes (all, or one project's) and every lesson as
                                              JSON lines to stdout, or to a new file (never overwritten).
  factory memory import --file <f>            Add the notes and lessons of an export file, skipping those already
                                              stored; a malformed line stops it before anything is written.

Options:
  --project <name|path>  A registered project; uses its .factory/project.json.
  --config <path>        A project config file, for projects not registered. Ignored when --project is given.
  --no-dashboard    Do not start and open the dashboard (run and poll start it unless it is already running).
  --dry-run         Run everything locally (worktree, agents, checks, commits) but never push, open PRs,
                    label or comment on GitHub. The PR body is written to .factory/runs/<branch>.pr.md.

Nothing is ever merged by run or poll: each run ends in a pull request that a human reviews.
Only "phases run" merges, and only a low-risk phase that the checks and all 4 reviewers cleared.`;

const OPTIONS = {
  issue: { type: "string" },
  "task-file": { type: "string" },
  "dry-run": { type: "boolean", default: false },
  port: { type: "string", default: "4747" },
  config: { type: "string" },
  repo: { type: "string" },
  project: { type: "string" },
  text: { type: "string" },
  platform: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  "plan-version": { type: "string" },
  plan: { type: "string" },
  phase: { type: "string" },
  decision: { type: "string" },
  answer: { type: "string" },
  name: { type: "string" },
  parent: { type: "string" },
  owner: { type: "string" },
  agent: { type: "string" },
  style: { type: "string" },
  preset: { type: "string" },
  cwd: { type: "string" },
  lenses: { type: "string" },
  reason: { type: "string" },
  "base-ref": { type: "string" },
  "committed-only": { type: "boolean", default: false },
  "escalate-item": { type: "string" },
  "escalate-reason": { type: "string" },
  consent: { type: "string" },
  scope: { type: "string" },
  lens: { type: "string" },
  file: { type: "string" },
  challenge: { type: "boolean", default: false },
  confirm: { type: "boolean", default: false },
  criteria: { type: "string" },
  json: { type: "boolean", default: false },
  quiet: { type: "boolean", default: false },
  "no-gitignore": { type: "boolean", default: false },
  event: { type: "string" },
  "no-cache": { type: "boolean", default: false },
  force: { type: "boolean", default: false },
  check: { type: "boolean", default: false },
  "no-dashboard": { type: "boolean", default: false },
  "run-phases": { type: "boolean", default: false },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

/**
 * Options that are set to something other than their default and are not in `allowed`. Every option is global to
 * parseArgs, so a command that must not silently ignore one (a --dry-run it does not honor) rejects these.
 */
function unsupportedOptions(values: Record<string, unknown>, allowed: readonly string[]): string[] {
  const defaults: Record<string, { type: string; default?: unknown }> = OPTIONS;
  return Object.keys(values).filter((name) => !allowed.includes(name) && values[name] !== undefined && values[name] !== defaults[name]?.default);
}

async function main(): Promise<number> {
  // --version is a boolean flag everywhere else; `plan approve|show` takes a number, so it is renamed for plan only.
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "plan" ? rawArgs.map((a) => (a === "--version" ? "--plan-version" : a)) : rawArgs;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
  const command = positionals[0];
  if (values.version && process.argv.length > 3) {
    // -v after a command must not swallow it: the version flag is only valid on its own.
    console.error("--version and -v must be the only argument; nothing was run.");
    return 1;
  }
  // The same read for --version and the usage header: package.json of the installed factory.
  const installedVersion = async (): Promise<string | undefined> => {
    const { readFactoryVersion } = await import("./harness/doctor.ts");
    const { HARNESS_DIR } = await import("./harness/rules.ts");
    return readFactoryVersion(resolve(HARNESS_DIR, ".."));
  };
  if (values.version) {
    const version = await installedVersion();
    if (!version) {
      console.error("Cannot read the version from package.json.");
      return 1;
    }
    console.log(version);
    return 0;
  }
  if (values.help || !command) {
    console.log(usageText(await installedVersion()));
    return command ? 0 : 1;
  }

  if (command === "mcp") {
    // stdout belongs to the MCP protocol: nothing else may be printed in this mode.
    // The client starts this process in its session folder, so that folder names the current project.
    // Loaded here only: node:sqlite stays out of every other command, and if it fails the lessons are still served.
    let notes: MemoryServerOptions = {};
    try {
      const { SqliteNotes } = await import("./adapters/notes.ts");
      notes = { notes: new SqliteNotes(), cwd: process.cwd() };
    } catch (error) {
      console.error(`ai-factory-memory: session notes unavailable (${error instanceof Error ? error.message : error}); serving lessons only.`);
    }
    const server = createMemoryServer(new JsonlMemory(), notes);
    await server.connect(new StdioServerTransport());
    return new Promise<number>(() => {}); // served until the client closes the process
  }

  if (command === "check") {
    const { checkCommand } = await import("./checkpoint/cli.ts");
    const { code, output, stderr } = await checkCommand({
      action: positionals[1],
      arg: positionals[2],
      cwd: resolve(values.cwd ?? process.cwd()),
      lenses: values.lenses,
      reason: values.reason,
      baseRef: values["base-ref"],
      committedOnly: values["committed-only"] === true,
      escalateItem: values["escalate-item"],
      escalateReason: values["escalate-reason"],
      consent: values.consent,
      scope: values.scope,
      lens: values.lens,
      file: values.file,
      challenge: values.challenge === true,
      confirm: values.confirm === true,
      criteria: values.criteria,
      json: values.json === true,
    });
    if (output) ((stderr ?? code === 1) ? console.error : console.log)(output);
    return code;
  }

  if (command === "skills" && positionals[1] === "index") {
    const { indexSkills } = await import("./harness/skillIndex.ts");
    const r = await indexSkills(resolve(values.cwd ?? process.cwd()), { noGitignore: values["no-gitignore"] === true });
    if (!values.quiet) {
      console.log(
        r.project
          ? `${r.path}: ${r.count} skill(s), ${r.changed ? "updated" : "already current"}${r.duplicates.length ? `; duplicates skipped: ${r.duplicates.join(", ")}` : ""}`
          : "Not a project folder; no skill index written.",
      );
    }
    return 0;
  }

  if (command === "codegraph" && positionals[1] === "init") {
    if (!values.cwd) {
      console.error("codegraph init needs --cwd <project root>.");
      return 1;
    }
    const { initCodegraph } = await import("./harness/codegraph.ts");
    const r = await initCodegraph(values.cwd);
    (r.ok ? console.log : console.error)(r.message);
    return r.ok ? 0 : 1;
  }

  if (command === "gate") {
    const cwd = resolve(values.cwd ?? process.cwd());
    const gate = await import("./checkpoint/gate.ts");
    if (positionals[1] === "init") {
      const { factoryCommand } = await import("./harness/install.ts");
      const done = await gate.initGate(cwd, factoryCommand(resolve(dirname(fileURLToPath(import.meta.url)), "..")));
      console.log(done.length ? `Gate: ${done.join(", ")}.` : "Gate: already set up.");
      return 0;
    }
    // review, capture and run make no AI call; --no-cache is accepted for old hooks and ignored (run only reads seals).
    const { gateCommand } = await import("./checkpoint/cli.ts");
    const { code, output, stderr } = await gateCommand({ action: positionals[1], cwd, file: values.file });
    if (output) (stderr ? console.error : console.log)(output);
    return code;
  }

  if (command === "plan") {
    const unsupported = unsupportedOptions(values, ["text", "platform", "dry-run", "json", "model", "effort", "plan-version"]);
    if (unsupported.length) {
      console.error(`plan does not support ${unsupported.map((name) => `--${name}`).join(", ")}`);
      return 1;
    }
    const { planCommand } = await import("./commands/plan.ts");
    const { JsonPlanStore } = await import("./adapters/planStore.ts");
    const { code, output, stderr } = await planCommand(
      { action: positionals[1], id: positionals[2], platform: values.platform, text: values.text, version: values["plan-version"], dryRun: values["dry-run"] === true, json: values.json === true, model: values.model, effort: values.effort },
      {
        store: new JsonPlanStore(),
        planner: async ({ dryRun, model, effort }) => {
          if (dryRun) return new (await import("./adapters/offlinePlanner.ts")).OfflinePlanner();
          return new (await import("./adapters/claudePlanner.ts")).ClaudePlanner({ model, effort, maxTurns: 6 });
        },
        memory: values["dry-run"] === true ? undefined : new JsonlMemory(),
      },
    );
    if (output) (stderr ? console.error : console.log)(output);
    return code;
  }

  if (command === "create") {
    const unsupported = unsupportedOptions(values, ["name", "parent", "owner", "dry-run", "json", "run-phases"]);
    if (unsupported.length) {
      console.error(`create does not support ${unsupported.map((name) => `--${name}`).join(", ")}`);
      return 1;
    }
    const { createCommand } = await import("./commands/create.ts");
    const { JsonPlanStore } = await import("./adapters/planStore.ts");
    const { FsProjectFiles } = await import("./adapters/projectFiles.ts");
    const { GitCli } = await import("./adapters/gitRepo.ts");
    const { GhRepoHost } = await import("./adapters/ghRepoHost.ts");
    const { projectConfigBuilder } = await import("./adapters/projectInit.ts");
    const { JsonBuildStatusStore } = await import("./adapters/buildStatusStore.ts");
    const plans = new JsonPlanStore();
    const { code, output, stderr } = await createCommand(
      { id: positionals[1], name: values.name, parent: values.parent ? resolve(values.parent) : undefined, owner: values.owner, dryRun: values["dry-run"] === true, json: values.json === true, runPhases: values["run-phases"] === true },
      {
        plans,
        files: new FsProjectFiles(),
        git: new GitCli(),
        host: new GhRepoHost(),
        catalog: new ProjectRegistry(),
        config: projectConfigBuilder,
        build: new JsonBuildStatusStore(),
        // The same use case and wiring as `factory phases run --project <name>`, on the project just created.
        runPhases: async ({ planId, dir }) => {
          const { runPhases } = await import("./application/phaseRunner.ts");
          const { JsonPhaseStateStore } = await import("./adapters/phaseStateStore.ts");
          const { GhMerger } = await import("./adapters/ghMerger.ts");
          const { PipelinePhaseRunner } = await import("./adapters/pipelinePhaseRunner.ts");
          const { JsonlAudit } = await import("./adapters/jsonlAudit.ts");
          const projectConfig = join(dir, ".factory", "project.json");
          const config = await loadConfig(projectConfig);
          const record = await plans.load(planId);
          if (!record) throw new Error(`Plan "${planId}" not found.`);
          const runsDir = runsDirFor(projectConfig);
          const { ClaudeAdvisor } = await import("./adapters/claudeAdvisor.ts");
          const deps = { repoPath: config.target.repoPath, store: new JsonPhaseStateStore(), tasks: new PipelinePhaseRunner(config, { runsDir }), merger: new GhMerger(), audit: new JsonlAudit(runsDir) };
          return runPhases({ record }, { ...deps, advisor: new ClaudeAdvisor() });
        },
      },
    );
    if (output) (stderr ? console.error : console.log)(output);
    return code;
  }

  if (command === "usage") {
    const { recordUsage, usageReport } = await import("./harness/usage.ts");
    if (positionals[1] === "record") {
      await recordUsage(values.agent ?? "unknown", values.event ?? "event").catch(() => undefined);
      return 0;
    }
    for (const line of await usageReport()) console.log(line);
    return 0;
  }

  if (command === "update") {
    // Refuse before anything runs: an ignored --dry-run would pull, install and sync for real.
    const unsupported = unsupportedOptions(values, ["check"]);
    if (unsupported.length) {
      console.error(`update does not support ${unsupported.map((name) => `--${name}`).join(", ")}; use "factory update --check" to see what would change`);
      return 1;
    }
    return updateCommand(values.check === true);
  }
  if (command === "memory") {
    const unsupported = unsupportedOptions(values, ["project", "file"]);
    if (unsupported.length) {
      console.error(`memory does not support ${unsupported.map((name) => `--${name}`).join(", ")}`);
      return 1;
    }
    // Loaded here only, so node:sqlite stays out of every other command; the stores open once the arguments are valid.
    const { memoryCommand } = await import("./adapters/memoryTransfer.ts");
    const { SqliteNotes } = await import("./adapters/notes.ts");
    return memoryCommand(
      {
        action: positionals[1],
        project: values.project,
        file: values.file === undefined ? undefined : resolve(values.file),
        open: () => ({ notes: new SqliteNotes(), lessons: new JsonlMemory() }),
      },
      { out: console.log, err: console.error },
    );
  }
  if (command === "config") {
    const unsupported = unsupportedOptions(values, []);
    if (unsupported.length) {
      console.error(`config does not support ${unsupported.map((name) => `--${name}`).join(", ")}`);
      return 1;
    }
    // Scripts and CI keep the plain commands: the UI starts only with a terminal on both ends, and Ink loads only then.
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("factory config needs an interactive terminal; use the factory commands instead.");
      return 1;
    }
    const { configCommand } = await import("./tui/index.tsx");
    return configCommand();
  }
  if (command === "setup") return setupCommand(positionals[1], positionals[2], values.agent, values["dry-run"] === true, values.json === true, values.style, values.preset, positionals.slice(3));

  const registry = new ProjectRegistry();
  await recordFactoryHome();

  if (command === "dashboard") {
    const sources = async () => (await registry.list()).map((p) => ({ project: p.name, dir: runsDirFor(p.configPath) }));
    const { localActions } = await import("./dashboard/actions.ts");
    const { JsonPlanStore } = await import("./adapters/planStore.ts");
    const { JsonPhaseStateStore } = await import("./adapters/phaseStateStore.ts");
    const { JsonlAudit } = await import("./adapters/jsonlAudit.ts");
    const { spawnFactoryCli } = await import("./adapters/dashboardLauncher.ts");
    const { DEFAULT_PLANNER_MODEL, DEFAULT_PLANNER_EFFORT } = await import("./commands/plan.ts");
    const actions = localActions({
      plans: new JsonPlanStore(),
      registry,
      phaseStore: new JsonPhaseStateStore(),
      build: new (await import("./adapters/buildStatusStore.ts")).JsonBuildStatusStore(),
      planner: async ({ dryRun }) =>
        dryRun
          ? new (await import("./adapters/offlinePlanner.ts")).OfflinePlanner()
          : new (await import("./adapters/claudePlanner.ts")).ClaudePlanner({ model: DEFAULT_PLANNER_MODEL, effort: DEFAULT_PLANNER_EFFORT, maxTurns: 6 }),
      advisor: async () => new (await import("./adapters/claudeAdvisor.ts")).ClaudeAdvisor(),
      auditFor: (project) => new JsonlAudit(runsDirFor(project.configPath)),
      spawnFactory: spawnFactoryCli(fileURLToPath(import.meta.url), process.cwd()),
      merger: new (await import("./adapters/ghMerger.ts")).GhMerger(),
      prReader: new (await import("./adapters/ghPullRequestReader.ts")).GhPullRequestReader(),
      memory: new JsonlMemory(),
    });
    // A fresh random token per start: it travels only inside the page this server serves.
    const url = await startDashboard(sources, Number(values.port), { actions });
    console.log(`AI Factory dashboard: ${url} (Ctrl+C to stop)`);
    return new Promise<number>(() => {}); // keep serving until interrupted
  }

  if (command === "projects") {
    const projects = await registry.list();
    if (!projects.length) console.log('No projects yet. Register one with: factory add --repo <path>');
    for (const p of projects) console.log(`${p.name.padEnd(24)} ${p.repoPath}`);
    return 0;
  }

  if (command === "add") {
    if (!values.repo) {
      console.error("add requires --repo <path>");
      return 1;
    }
    const repo = resolve(values.repo);
    let projectConfig: string;
    if (values.config) {
      // An explicit config: register it as is, without writing into the repo.
      projectConfig = resolve(values.config);
      await loadConfig(projectConfig);
    } else {
      const init = await initProject(repo);
      if (init.created) console.log(`Created ${init.path} (detected stack: ${init.stack}). Review it and commit it with the project.`);
      projectConfig = init.path;
    }
    const entry = await registry.add({ name: values.name, repoPath: repo, configPath: projectConfig });
    console.log(`Registered "${entry.name}" → ${entry.repoPath}`);
    return 0;
  }

  if (command === "init") {
    if (!values.repo) {
      console.error("init requires --repo <path>");
      return 1;
    }
    const result = await initProject(resolve(values.repo), { force: values.force === true });
    console.log(
      result.created
        ? `Created ${result.path} (detected stack: ${result.stack}). Review it and commit it with the project.`
        : `${result.path} already exists; use --force to regenerate it.`,
    );
    return 0;
  }

  // `poll` with no project polls every registered project, one after another, under one lock.
  if (command === "deliver") {
    const { deliverCommand } = await import("./commands/deliver.ts");
    const result = await deliverCommand({ project: values.project, config: values.config, json: values.json === true });
    process.stdout.write(result.output);
    process.stderr.write(result.stderr);
    return result.code;
  }

  if (command === "poll" && !values.project && !values.config) {
    const projects = await registry.list();
    if (!projects.length) {
      console.log("No projects registered. Register one with: factory add --repo <path>");
      return 0;
    }
    return withPollLock(async () => {
      let code = 0;
      for (const p of projects) {
        console.log(`— ${p.name}`);
        // Each project loads in turn, as before: a broken config stops at that project, after the ones before it ran.
        const config = await loadConfig(p.configPath).catch((error: unknown) => {
          if (error instanceof ProviderSettingsRefused) return error;
          throw error;
        });
        if (config instanceof ProviderSettingsRefused) {
          // A refused provider setting skips this project only; the others still run.
          console.error(`${p.name}: ${config.message}`);
          code = Math.max(code, 1);
          continue;
        }
        const { wireForRun } = await import("./wire.ts");
        // A project whose configured non-Claude provider is missing or logged out is skipped; the others still run.
        const wired = await wireForRun(config, { dryRun: values["dry-run"] === true, runsDir: runsDirFor(p.configPath), projectName: p.name });
        if ("error" in wired) {
          console.error(`${p.name}: ${wired.error}`);
          code = Math.max(code, 1);
          continue;
        }
        code = Math.max(code, await pollOnce(wired.deps, wired.settings, config.intake.label));
      }
      return code;
    });
  }

  let configPath: string;
  if (values.project) {
    const project = await registry.find(values.project);
    if (!project) {
      console.error(`Unknown project "${values.project}". Registered: ${(await registry.list()).map((p) => p.name).join(", ") || "none"}.`);
      return 1;
    }
    configPath = project.configPath;
  } else if (values.config) {
    configPath = resolve(values.config);
  } else {
    console.error(`${command} needs --project <name> or --config <path>. Registered projects: factory projects`);
    return 1;
  }
  const config = await loadConfig(configPath);
  // A project config (inside <repo>/.factory) registers its project the first time it is used, e.g. from the plugin.
  if (configPath.endsWith(join(".factory", "project.json"))) await registry.add({ repoPath: config.target.repoPath, configPath });

  if (command === "check-config") {
    console.log(`Config: ${configPath}`);
    console.log(`Target: ${config.target.githubRepo} at ${config.target.repoPath} (base ${config.target.baseBranch})`);
    console.log(`Checks: ${config.checks.commands.join(" && ")}`);
    console.log(`Limits: ${config.limits.maxRounds} rounds, $${config.limits.maxCostUsd} per task`);
    return 0;
  }

  if (command === "phases") {
    const unsupported = unsupportedOptions(values, ["project", "config", "plan", "phase", "decision", "answer", "json"]);
    if (unsupported.length) {
      console.error(`phases does not support ${unsupported.map((name) => `--${name}`).join(", ")}`);
      return 1;
    }
    const { phasesCommand } = await import("./commands/phases.ts");
    const { JsonPhaseStateStore, readAppPlanId } = await import("./adapters/phaseStateStore.ts");
    const { JsonPlanStore } = await import("./adapters/planStore.ts");
    const { GhMerger } = await import("./adapters/ghMerger.ts");
    const { PipelinePhaseRunner } = await import("./adapters/pipelinePhaseRunner.ts");
    const { JsonlAudit } = await import("./adapters/jsonlAudit.ts");
    const runsDir = runsDirFor(configPath);
    const { code, output, stderr } = await phasesCommand(
      { action: positionals[1], plan: values.plan, phase: values.phase, decision: values.decision, answer: values.answer, json: values.json === true },
      {
        repoPath: config.target.repoPath,
        store: new JsonPhaseStateStore(),
        plans: new JsonPlanStore(),
        tasks: new PipelinePhaseRunner(config, { runsDir }),
        merger: new GhMerger(),
        audit: new JsonlAudit(runsDir),
        readAppPlanId,
        build: new (await import("./adapters/buildStatusStore.ts")).JsonBuildStatusStore(),
        advisor: new (await import("./adapters/claudeAdvisor.ts")).ClaudeAdvisor(),
      },
    );
    if (output) (stderr ? console.error : console.log)(output);
    return code;
  }

  const taskFile = values["task-file"];
  const text = values.text;
  const dryRun = values["dry-run"] === true || taskFile !== undefined;
  // Only run and poll need the issue factory's AI adapters; every other command starts without loading them.
  const { wire, wireForRun } = await import("./wire.ts");
  const wireOptions = { dryRun, taskFile, text, runsDir: runsDirFor(configPath) };
  // run and poll check every configured non-Claude provider first: nothing starts when one is missing or logged out.
  const wired = command === "run" || command === "poll" ? await wireForRun(config, wireOptions) : wire(config, wireOptions);
  if ("error" in wired) {
    console.error(wired.error);
    return 1;
  }
  const { deps, settings } = wired;
  if (dryRun) console.log("Dry run: nothing will be pushed, opened, labeled or commented on GitHub.");

  if ((command === "run" || command === "poll") && values["no-dashboard"] !== true) {
    const dashboard = await ensureDashboard(Number(values.port), systemDashboardDeps(fileURLToPath(import.meta.url), process.cwd()));
    if (dashboard.started) console.log(`Dashboard opened: ${dashboard.url}`);
    else if (dashboard.error) console.warn(`Dashboard not opened (${dashboard.error}); the run goes on.`);
    else console.log(`Dashboard already running: ${dashboard.url}`);
  }

  if (command === "run") {
    const issue = taskFile || text ? 0 : Number(values.issue);
    if (!taskFile && !text && (!Number.isInteger(issue) || issue <= 0)) {
      console.error('run requires --issue <number>, --text "<request>" or --task-file <file.md>');
      return 1;
    }
    const outcome = await runTask(issue, deps, settings);
    console.log(JSON.stringify(outcome, null, 2));
    return outcome.status === "failed" ? 1 : 0;
  }

  if (command === "poll") {
    return withPollLock(() => pollOnce(deps, settings, config.intake.label));
  }

  console.error(`Unknown command "${command}".\n\n${usageText(await installedVersion())}`);
  return 1;
}

/** `factory setup install|sync|uninstall|doctor|restore`: the harness for each agent, backed up before every write. */
async function setupCommand(
  action: string | undefined,
  arg: string | undefined,
  agentList: string | undefined,
  dryRun: boolean,
  json: boolean,
  style: string | undefined,
  preset: string | undefined,
  extraIds: string[] = [],
): Promise<number> {
  // Only install takes --style and --preset; any other subcommand refuses them before doing anything.
  if (style !== undefined && (action === "sync" || action === "uninstall" || action === "doctor" || action === "restore")) {
    const { styleOnlyOnInstall } = await import("./harness/setup.ts");
    console.error(styleOnlyOnInstall(action));
    return 1;
  }
  if (preset !== undefined && (action === "sync" || action === "uninstall" || action === "doctor" || action === "restore")) {
    const { presetOnlyOnInstall } = await import("./harness/preset.ts");
    console.error(presetOnlyOnInstall(action));
    return 1;
  }
  if (action === "doctor") {
    const { commandOnPath, runDoctor } = await import("./harness/doctor.ts");
    const { HARNESS_DIR } = await import("./harness/rules.ts");
    const { DEFAULT_NOTES_FILE } = await import("./adapters/notes.ts");
    return runDoctor({
      home: homedir(),
      factoryHome: resolve(HARNESS_DIR, ".."),
      notesFile: DEFAULT_NOTES_FILE,
      nodeVersion: process.version,
      agentList,
      hasCommand: commandOnPath,
      launcher: { env: process.env, platform: process.platform },
      json,
      out: console.log,
      err: console.error,
    });
  }
  const { setupAgents } = await import("./harness/setup.ts");
  const { Backups } = await import("./harness/backups.ts");
  const backups = new Backups(join(FACTORY_HOME, "backups"));
  if (action === "restore") {
    if (!arg) {
      console.error("setup restore needs a backup id (printed by setup install).");
      return 1;
    }
    // Each id undoes one agent's step; extra ids are refused rather than silently ignored.
    if (extraIds.length > 0) {
      console.error("setup restore takes one backup id; run it once per id.");
      return 1;
    }
    for (const path of await backups.restore(arg)) console.log(`restored ${path}`);
    return 0;
  }
  if (action !== "install" && action !== "sync" && action !== "uninstall") {
    console.error('setup needs "install", "sync", "uninstall", "doctor" or "restore <backup id>".');
    return 1;
  }
  // Only these real calls run `claude mcp add` (install, sync) or `claude mcp remove` (uninstall); setupAgents runs
  // nothing external without them.
  const { commandOnPath } = await import("./harness/doctor.ts");
  const { runCommand } = await import("./harness/claudeMcp.ts");
  return setupAgents({ action, agentList, dryRun, home: homedir(), backups, style, preset, hasCommand: commandOnPath, runCommand, launcher: { env: process.env, platform: process.platform }, out: console.log, err: console.error });
}

/** `factory update [--check]`: fast-forward this checkout to origin/main, reinstall changed dependencies, resync. */
async function updateCommand(check: boolean): Promise<number> {
  const { isNpmInstall, realExec, runUpdate } = await import("./harness/update.ts");
  const { HARNESS_DIR } = await import("./harness/rules.ts");
  const exec = (cmd: string, args: string[], cwd: string) => realExec(cmd, args, cwd);
  const factoryHome = resolve(HARNESS_DIR, "..");
  // An npm install has no .git: there is nothing to pull, so update only names the npm command.
  const npmInstall = isNpmInstall(factoryHome);
  return runUpdate({ factoryHome, npmInstall, execPath: process.execPath, check, exec, out: console.log, err: console.error });
}

/** One poll at a time across the machine: a scheduled poll can outlast its interval. */
async function withPollLock(fn: () => Promise<number>): Promise<number> {
  const release = await acquireLock(join(FACTORY_HOME, "poll.lock"));
  if (!release) {
    console.log("Another poll is still running; skipping this one.");
    return 0;
  }
  try {
    return await fn();
  } finally {
    await release();
  }
}

/** Lets the Claude Code plugin (or any launcher) find this checkout: ~/.ai-factory/home. */
async function recordFactoryHome(): Promise<void> {
  try {
    await mkdir(FACTORY_HOME, { recursive: true });
    await writeFile(join(FACTORY_HOME, "home"), resolve(dirname(fileURLToPath(import.meta.url)), ".."), "utf8");
  } catch {
    // Best effort: only launchers rely on it, and they have other ways to find the factory.
  }
}

async function pollOnce(deps: FactoryDeps, settings: FactorySettings, label: string): Promise<number> {
  const pending = await deps.source.listPending();
  console.log(`${new Date().toISOString()} ${pending.length} pending issue(s) labeled "${label}".`);
  let failures = 0;
  // Sequential on purpose in v0: one worktree and one budget at a time keeps runs easy to audit.
  for (const task of pending) {
    const outcome = await runTask(task.externalId, deps, settings);
    console.log(JSON.stringify({ issue: task.externalId, ...outcome }));
    if (outcome.status === "failed") failures++;
  }
  return failures > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
