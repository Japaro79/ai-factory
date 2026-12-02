import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { same, type ProjectEntry } from "../adapters/projectRegistry.ts";
import { loadCheckpoint, previewCheckpoint, saveCheckpoint, type CheckChoice, type CheckpointPreview, type CheckpointStatus } from "./checkpointState.ts";
import { loadConfig, providerOf, type ProviderName } from "../config.ts";
import type { Backups } from "../harness/backups.ts";
import type { CommandRunner } from "../harness/claudeMcp.ts";
import { runDoctor } from "../harness/doctor.ts";
import { agentModels, MODEL_AGENTS, renderAgents, withAgentModel, type InstallOptions } from "../harness/install.ts";
import { storedPreset } from "../harness/preset.ts";
import { AGENTS, harnessInstalled, HARNESS_DIR, type AgentId } from "../harness/rules.ts";
import type { LauncherEnv } from "../harness/launcher.ts";
import { setupAgents, storeHarnessSetting } from "../harness/setup.ts";
import { DEFAULT_SETTINGS_FILE, readHarnessSettings, storedStyle } from "../harness/style.ts";

/**
 * The state layer of `factory config`: plain async actions over the existing setup and doctor functions, with no Ink or
 * React import, so they are tested on their own and the screens only render what they return. Nothing here writes on
 * its own: every write goes through setupAgents or the harness.json writer setup uses, which back up first and print the
 * restore line. The project configs are only read: there is no project-config writer yet.
 */

/** Where the actions read and write; the CLI passes the real home and commands, tests a temp home and fakes. */
export interface TuiEnv {
  home: string;
  backups: Backups;
  /** The same options setup and doctor take; settingsFile defaults to ~/.ai-factory/harness.json. */
  planOptions?: InstallOptions;
  /** The factory checkout, for the doctor's dependency check. */
  factoryHome: string;
  notesFile: string;
  nodeVersion: string;
  hasCommand: (command: string) => Promise<boolean>;
  /** Runs `claude mcp add|remove`. Only the CLI passes the real runner; absent means nothing external runs. */
  runCommand?: CommandRunner;
  /** The registered projects, as `factory projects` lists them; absent means none. */
  projects?: { list(): Promise<ProjectEntry[]>; file?: string };
  /** The global Checkpoint settings file (check.json); defaults to ~/.ai-factory/check.json. */
  checkSettings?: string;
  /** The directory `factory config` started in, which is the repository of the Checkpoint switch when `factory check` would find one there. */
  cwd?: string;
  /** The PATH and platform for the `factory` launcher. Only the CLI passes the real ones; absent means none is touched. */
  launcher?: LauncherEnv;
}

export type AgentAction = "install" | "sync" | "uninstall";

export interface AgentStatus {
  agent: AgentId;
  installed: boolean;
}

export interface Settings {
  preset: string;
  style: string;
}

/** One printed line, in the order the command printed it; error lines went to stderr. */
export interface OutputLine {
  text: string;
  error: boolean;
}

/** What a command printed and its exit code. */
export interface Outcome {
  code: number;
  lines: OutputLine[];
}

/** A read that cannot reject: its value, or the message of what went wrong. */
export type Loaded<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs a read, turning a thrown error into its message, so a screen shows it instead of waiting forever. */
export async function settle<T>(read: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { value: await read() };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

/** Every agent setup knows, in its order, with whether the harness is installed in it. */
export async function loadAgents(env: TuiEnv): Promise<AgentStatus[]> {
  const agents: AgentStatus[] = [];
  for (const agent of AGENTS) agents.push({ agent, installed: await harnessInstalled(agent, env.home) });
  return agents;
}

/** The stored preset and style; a stored value that is not valid shows the refusal setup would print. */
export async function loadSettings(env: TuiEnv): Promise<Settings> {
  const file = env.planOptions?.settingsFile ?? DEFAULT_SETTINGS_FILE;
  const shown = (read: Promise<string>) => read.catch((error: unknown) => `invalid (${messageOf(error)})`);
  return { preset: await shown(storedPreset(file)), style: await shown(storedStyle(file)) };
}

/** What the Agents screen shows; an error stands in for the agents or the settings that could not be read. */
export interface AgentsOverview {
  agents?: AgentStatus[];
  settings?: Settings;
  error?: string;
}

/** The agents and the stored settings, read together; it never rejects, so the screen never stays on "Reading". */
export async function loadOverview(env: TuiEnv): Promise<AgentsOverview> {
  const [agents, settings] = await Promise.all([settle(() => loadAgents(env)), settle(() => loadSettings(env))]);
  const error = agents.error ?? settings.error;
  return { agents: agents.value, settings: settings.value, ...(error === undefined ? {} : { error }) };
}

/** The actions that make sense for an agent: install when it has no harness, sync or uninstall when it has one. */
export const agentActions = (installed: boolean): AgentAction[] => (installed ? ["sync", "uninstall"] : ["install"]);

/** `factory setup <action> --agent <agent> --dry-run`: what the action would change, writing nothing. */
export const previewAgentAction = (env: TuiEnv, agent: AgentId, action: AgentAction): Promise<Outcome> => setupFor(env, agent, action, true);

/** `factory setup <action> --agent <agent>`: the real run, with the backup id and restore line setupAgents prints. */
export const runAgentAction = (env: TuiEnv, agent: AgentId, action: AgentAction): Promise<Outcome> => setupFor(env, agent, action, false);

async function setupFor(env: TuiEnv, agent: AgentId, action: AgentAction, dryRun: boolean): Promise<Outcome> {
  return capture((out, err) =>
    setupAgents({
      action,
      agentList: agent,
      dryRun,
      home: env.home,
      backups: env.backups,
      planOptions: env.planOptions,
      hasCommand: env.hasCommand,
      runCommand: env.runCommand,
      launcher: env.launcher,
      out,
      err,
    }),
  );
}

/** `factory setup doctor`: the read-only health lines. */
export async function loadHealth(env: TuiEnv): Promise<Outcome> {
  return capture((out, err) =>
    runDoctor({
      home: env.home,
      factoryHome: env.factoryHome,
      notesFile: env.notesFile,
      nodeVersion: env.nodeVersion,
      planOptions: env.planOptions,
      hasCommand: env.hasCommand,
      launcher: env.launcher,
      json: false,
      out,
      err,
    }),
  );
}

/** Collects what a command prints through its out and err callbacks; a thrown error becomes an error line and code 1. */
async function capture(fn: (out: (line: string) => void, err: (line: string) => void) => Promise<number>): Promise<Outcome> {
  const lines: OutputLine[] = [];
  try {
    const code = await fn(
      (text) => lines.push({ text, error: false }),
      (text) => lines.push({ text, error: true }),
    );
    return { code, lines };
  } catch (error) {
    lines.push({ text: messageOf(error), error: true });
    return { code: 1, lines };
  }
}

const settingsFileOf = (env: TuiEnv) => env.planOptions?.settingsFile ?? DEFAULT_SETTINGS_FILE;

/** An agent that takes a subagent model: one column of the Models table. */
export type ModelAgent = (typeof MODEL_AGENTS)[number];

/** The `agents` map of harness.json as a table: one row per subagent, one column per agent that takes a model. */
export interface ModelsTable {
  file: string;
  agents: ModelAgent[];
  subagents: { name: string; models: Partial<Record<AgentId, string>> }[];
  /** Why the table is empty: harness.json cannot be read as the settings object, so no model is shown as default. */
  problem?: string;
}

/** Why harness.json cannot be edited as the settings object (not valid JSON, or a root that is not an object), if so. */
async function harnessProblem(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    // No file means every model is the default; a file that exists but cannot be read must not look like that.
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? undefined : `${file} cannot be read (${code ?? "error"}); fix its permissions or remove it.`;
  }
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `${file} is not valid JSON; fix it by hand (comments and trailing commas are not allowed).`;
  }
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(parsed)) return `${file} is not a JSON object; fix it by hand.`;
  return modelsProblem(parsed, file);
}

/** Why the `agents` map of a settings object cannot hold models, by kind only (the wrong value is never shown). */
function modelsProblem(settings: Record<string, any>, file: string): string | undefined {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  // A root that is not an object keeps the refusal of the writer itself.
  if (!isObject(settings)) return undefined;
  const agents = settings.agents;
  const valid = agents === undefined || (isObject(agents) && Object.values(agents).every((models) => isObject(models) && Object.values(models).every((model) => typeof model === "string")));
  return valid ? undefined : `${file}: "agents" is not a valid models map (each subagent needs a model string per agent); fix it by hand.`;
}

/**
 * Every subagent the harness ships, in its order, with the model harness.json sets per agent (none means the agent's
 * default). An entry for a subagent the harness no longer ships is listed after them, so the table matches the file.
 */
export async function loadModels(env: TuiEnv): Promise<ModelsTable> {
  const file = settingsFileOf(env);
  const problem = await harnessProblem(file);
  if (problem) return { file, agents: [...MODEL_AGENTS], subagents: [], problem };
  const models = await agentModels(file);
  const shipped = (await renderAgents(env.planOptions?.harnessDir ?? HARNESS_DIR)).map((a) => a.name);
  const names = [...shipped, ...Object.keys(models).filter((name) => !shipped.includes(name))];
  return { file, agents: [...MODEL_AGENTS], subagents: names.map((name) => ({ name, models: { ...(models[name] ?? {}) } })) };
}

/** What saving one model would change: the old and new value (undefined is the default), and the writer's dry run. */
export interface ModelPreview {
  file: string;
  subagent: string;
  agent: AgentId;
  from?: string;
  to?: string;
  /** The raw stored cell as JSON (absent when there is none), so a save can tell the file changed since this preview. */
  seen?: string;
  changed: boolean;
  outcome: Outcome;
}

/** The typed value, trimmed; empty means the default, so the entry is removed. */
const modelValue = (typed: string) => typed.trim() || undefined;

/** Stores (or, as a dry run, plans) one subagent model through the harness.json writer setup's --style and --preset use. */
function storeModel(env: TuiEnv, subagent: string, agent: AgentId, typed: string, dryRun: boolean, out: (line: string) => void, guard?: (settings: Record<string, any>) => void): Promise<boolean> {
  const model = modelValue(typed);
  return storeHarnessSetting(
    { file: settingsFileOf(env), backups: env.backups, dryRun, out },
    `${subagent} model for ${agent}`,
    model ?? "default (entry removed)",
    (settings) => {
      guard?.(settings);
      return withAgentModel(settings, subagent, agent, model);
    },
  );
}

/** The stored value of one cell exactly as the file holds it (undefined when absent). */
const rawCell = (settings: Record<string, any>, subagent: string, agent: AgentId): unknown => settings?.agents?.[subagent]?.[agent];

/** The dry run of saving one model: what changes and in which file, writing nothing. */
export async function previewModel(env: TuiEnv, subagent: string, agent: AgentId, typed: string): Promise<ModelPreview> {
  const file = settingsFileOf(env);
  const settings = await readHarnessSettings(file);
  // A models map that cannot hold models is reported, never offered for a save.
  const problem = modelsProblem(settings, file);
  if (problem) return { file, subagent, agent, changed: false, outcome: { code: 1, lines: [{ text: problem, error: true }] } };
  const raw = rawCell(settings, subagent, agent);
  const from = typeof raw === "string" ? raw : undefined;
  const seen = JSON.stringify(raw);
  const to = modelValue(typed);
  let changed = false;
  const outcome = await capture(async (out) => {
    // An entry that is already empty has nothing to clear.
    changed = from === undefined && to === undefined ? false : await storeModel(env, subagent, agent, typed, true, out);
    if (!changed) out(`Nothing to change: ${subagent} already uses ${from ?? "the default"} for ${agent}.`);
    return 0;
  });
  return { file, subagent, agent, from, to, seen, changed, outcome };
}

/** A save result; `stale` is a fresh preview when the cell changed since the preview the save was confirmed on (nothing was written). */
export type SavedModel = Outcome & { stale?: ModelPreview };

class StaleCell extends Error {}
class InvalidModels extends Error {}

/**
 * Saves one model in harness.json after a backup, printing the backup id and the restore line. With `expected` (the
 * value the confirmed preview showed), a cell that changed since then is not overwritten: nothing is written and a fresh
 * preview comes back instead. The check reads the very settings the write is merged into.
 */
export async function saveModel(env: TuiEnv, subagent: string, agent: AgentId, typed: string, expected?: { seen?: string }): Promise<SavedModel> {
  let outside = false;
  let invalid: string | undefined;
  const guard = (settings: Record<string, any>) => {
    // The raw value, so a cell edited outside to a number, null or an object is a change too.
    if (expected && JSON.stringify(rawCell(settings, subagent, agent)) !== expected.seen) throw new StaleCell();
    // Whatever was seen, an invalid models map is never written over.
    const problem = modelsProblem(settings, settingsFileOf(env));
    if (problem) throw new InvalidModels(problem);
  };
  const outcome = await capture(async (out) => {
    try {
      await storeModel(env, subagent, agent, typed, false, out, guard);
    } catch (error) {
      if (error instanceof InvalidModels) {
        invalid = error.message;
        return 1;
      }
      if (!(error instanceof StaleCell)) throw error;
      outside = true;
    }
    return 0;
  });
  if (!outside) return invalid ? { ...outcome, lines: [{ text: invalid, error: true }] } : outcome;
  const fresh = await previewModel(env, subagent, agent, typed);
  fresh.outcome.lines.unshift({ text: "harness.json changed since the preview; nothing was written. This is a new preview of the same change.", error: false });
  return { ...outcome, stale: fresh };
}

/** The AI one factory role runs on; `role` is its key path in the project config. */
export interface RoleAi {
  role: string;
  provider: ProviderName;
  model: string;
}

/** One registered project and its roles, or why its config could not be read. */
export interface ProjectRoles {
  name: string;
  repoPath?: string;
  configPath: string;
  /** Whether `factory init --repo <repo> --force` rewrites this very config file (the one init writes for the repository). */
  rewritable?: boolean;
  /** A few settings of the loaded config: the target repository, the checks and the limits; never raw file text. */
  summary?: string[];
  roles?: RoleAi[];
  error?: string;
}

/**
 * What went wrong with a project config, by project, file and kind of problem only: a parse or validation message can
 * quote the file's values, so no text from the file is ever shown.
 */
function configProblem(name: string, configPath: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const unset = error instanceof Error ? /^environment variable (\w+) is not set/.exec(error.message)?.[1] : undefined;
  const kind =
    typeof code === "string" ? `cannot be read (${code})`
    : error instanceof SyntaxError ? "is not valid JSON"
    : unset ? `uses an unset variable ${unset}`
    : "is not a valid config";
  return `Project ${name} (${configPath}): the config ${kind}.`;
}

/**
 * The registered projects; a registry that cannot be read or is not the expected shape is reported by kind only (a parse
 * message can quote the file), and an entry without a name and a config path is skipped, so no text from the file shows.
 */
async function listProjects(env: TuiEnv): Promise<ProjectEntry[]> {
  const file = env.projects?.file ?? "the project registry";
  let projects: unknown;
  try {
    projects = (await env.projects?.list()) ?? [];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string") throw new Error(`${file} cannot be read (${code}).`);
    throw error instanceof SyntaxError ? new Error(`${file} is not valid JSON.`) : error instanceof TypeError ? new Error(`${file} is not a valid registry.`) : error;
  }
  if (!Array.isArray(projects)) throw new Error(`${file} is not a valid registry.`);
  return projects.filter((p): p is ProjectEntry => typeof p?.name === "string" && typeof p?.configPath === "string");
}

/**
 * The provider and model of each factory role, per registered project, read through loadConfig (Claude when the config
 * names no provider). Read-only: there is no project-config writer, so the screen shows the file and the key to edit.
 */
export const loadRoles = (env: TuiEnv): Promise<ProjectRoles[]> => readProjects(env, false);

/** loadRoles plus each project's repository and a summary of its config, for the Projects screen. */
export const loadProjectDetails = (env: TuiEnv): Promise<ProjectRoles[]> => readProjects(env, true);

async function readProjects(env: TuiEnv, details: boolean): Promise<ProjectRoles[]> {
  const projects = await listProjects(env);
  const result: ProjectRoles[] = [];
  for (const project of projects) {
    const entry = { name: project.name, ...(details ? { repoPath: typeof project.repoPath === "string" ? project.repoPath : undefined, rewritable: typeof project.repoPath === "string" && same(project.configPath, join(project.repoPath, ".factory", "project.json")) } : {}), configPath: project.configPath };
    try {
      const config = await loadConfig(project.configPath);
      const role = (key: string, settings: { provider?: ProviderName; model?: string }): RoleAi => {
        const provider = providerOf(settings);
        return { role: key, provider, model: settings.model ?? `${provider} default` };
      };
      result.push({
        ...entry,
        ...(details && {
          summary: [
            `target: ${config.target.githubRepo} (${config.target.baseBranch}), stack ${config.target.stack}`,
            `checks: ${config.checks.commands.length} command(s), ${config.checks.timeoutMinutes} min each`,
            `limits: ${config.limits.maxRounds} round(s), ${config.limits.maxCostUsd} USD`,
          ],
        }),
        roles: [
          role("specWriter", config.specWriter),
          role("builder", config.builder),
          ...(["security", "ux", "ui", "code"] as const).map((lens) => role(`reviewers.${lens}`, config.reviewers[lens])),
          role("memory.lessonWriter", config.memory.lessonWriter),
        ],
      });
    } catch (error) {
      result.push({ ...entry, error: configProblem(project.name, project.configPath, error) });
    }
  }
  return result;
}

/** The actions the container calls, bound to one environment. */
export interface TuiActions {
  loadAgents(): Promise<AgentStatus[]>;
  loadSettings(): Promise<Settings>;
  /** The agents and the settings together; never rejects. */
  loadOverview(): Promise<AgentsOverview>;
  preview(agent: AgentId, action: AgentAction): Promise<Outcome>;
  run(agent: AgentId, action: AgentAction): Promise<Outcome>;
  loadHealth(): Promise<Outcome>;
  loadModels(): Promise<Loaded<ModelsTable>>;
  previewModel(subagent: string, agent: AgentId, typed: string): Promise<ModelPreview>;
  saveModel(subagent: string, agent: AgentId, typed: string, expected?: { seen?: string }): Promise<SavedModel>;
  loadRoles(): Promise<Loaded<ProjectRoles[]>>;
  /** The registered projects with their configs, read-only; never rejects, and one bad project never hides the others. */
  loadProjects(): Promise<Loaded<{ registry: string; projects: ProjectRoles[] }>>;
  loadCheckpoint(): Promise<Loaded<CheckpointStatus>>;
  previewCheckpoint(choice: CheckChoice): Promise<CheckpointPreview>;
  saveCheckpoint(choice: CheckChoice): Promise<Outcome>;
}

export const bindActions = (env: TuiEnv): TuiActions => ({
  loadAgents: () => loadAgents(env),
  loadSettings: () => loadSettings(env),
  loadOverview: () => loadOverview(env),
  preview: (agent, action) => previewAgentAction(env, agent, action),
  run: (agent, action) => runAgentAction(env, agent, action),
  loadHealth: () => loadHealth(env),
  loadModels: () => settle(() => loadModels(env)),
  previewModel: (subagent, agent, typed) => previewModel(env, subagent, agent, typed),
  saveModel: (subagent, agent, typed, expected) => saveModel(env, subagent, agent, typed, expected),
  loadRoles: () => settle(() => loadRoles(env)),
  loadProjects: () => settle(async () => ({ registry: env.projects?.file ?? "the project registry", projects: await loadProjectDetails(env) })),
  loadCheckpoint: () => settle(() => loadCheckpoint(env)),
  previewCheckpoint: (choice) => previewCheckpoint(env, choice),
  saveCheckpoint: (choice) => saveCheckpoint(env, choice),
});
