import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { CheckStore, COMMON_DIR_ARGS, DEFAULT_GLOBAL_SETTINGS, readGlobalMode, resolveMode, writeGlobalMode, type Mode } from "../checkpoint/store.ts";
import type { Outcome, TuiEnv } from "./state.ts";

/**
 * The Checkpoint screen's state: the read-only `factory check mode status` plus the global and per-repository values,
 * and the switch `factory check mode on|off [--scope]`, which writes through the same CheckStore.setMode and
 * writeGlobalMode, so the files are byte-identical. Unlike the command, a write here takes a backup first, so
 * `factory setup restore <id>` undoes it (the backup holds the exact file path, in the home or in the git directory).
 */

export type Scope = "global" | "repo";

/** One switch the screen offers. */
export interface CheckChoice {
  scope: Scope;
  mode: "on" | "off";
}

export interface CheckpointStatus {
  mode: Mode;
  /** The raw value of each switch; anything but on or off counts as unset. */
  global?: "on" | "off";
  repo?: "on" | "off";
  globalFile: string;
  /** Why the global file will be replaced or cannot be written, when it is not a JSON object; by kind, never its text. */
  globalProblem?: string;
  /** The directory `factory config` started in when it is inside a repository, and the file its switch lives in. */
  repoRoot?: string;
  repoFile?: string;
  /** git could not be run at all (not installed or not on PATH), so no repository can be found. */
  gitMissing?: boolean;
}

const valid = (value: string | undefined): "on" | "off" | undefined => (value === "on" || value === "off" ? value : undefined);
const globalFileOf = (env: TuiEnv) => env.checkSettings ?? DEFAULT_GLOBAL_SETTINGS;

/**
 * Whether `cwd` is inside a repository, decided by the very git call CheckStore makes (made quietly here, so git's error
 * never reaches the screen): a bare repository and the git directory itself count, as they do for `factory check`.
 */
async function insideRepository(cwd: string): Promise<"yes" | "no" | "gitMissing"> {
  try {
    await promisify(execFile)("git", COMMON_DIR_ARGS, { cwd });
    return "yes";
  } catch (error) {
    // git itself could not start (ENOENT): that is not the same as a folder outside a repository.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "no";
    // A missing working folder also fails to spawn with ENOENT, and says nothing about git.
    return (await stat(cwd).then(() => true, () => false)) ? "gitMissing" : "no";
  }
}

/** What is wrong with the global settings file, by kind; undefined when it is missing or a JSON object. */
async function globalProblemOf(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? undefined : `${file} cannot be read (${code ?? "error"}); saving may fail.`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `${file} is not valid JSON; saving replaces it (a backup is taken first).`;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? undefined : `${file} is not a JSON object; saving replaces it (a backup is taken first).`;
}

/** The switches the status offers: global on and off, then, inside a repository, that repository's on and off. */
export function checkChoices(status: CheckpointStatus): CheckChoice[] {
  const scopes: Scope[] = status.repoRoot ? ["global", "repo"] : ["global"];
  return scopes.flatMap((scope) => (["on", "off"] as const).map((mode) => ({ scope, mode })));
}

/** The effective mode, its source and both values, read like `factory check mode status`; never writes. */
export async function loadCheckpoint(env: TuiEnv): Promise<CheckpointStatus> {
  const globalFile = globalFileOf(env);
  const globalProblem = await globalProblemOf(globalFile);
  const repoRoot = env.cwd ?? process.cwd();
  const inside = await insideRepository(repoRoot);
  if (inside !== "yes") {
    const global = await readGlobalMode(globalFile);
    return { mode: resolveMode(undefined, global), global: valid(global), globalFile, ...(globalProblem && { globalProblem }), ...(inside === "gitMissing" && { gitMissing: true }) };
  }
  const store = new CheckStore(repoRoot, globalFile);
  const { repo, global } = await store.scopes();
  return { mode: resolveMode(repo, global), global: valid(global), repo: valid(repo), globalFile, repoRoot, repoFile: join(store.dir, "mode"), ...(globalProblem && { globalProblem }) };
}

/** What a switch would change: the file, the old and new value of its scope, and the effective mode afterwards. */
export interface CheckpointPreview {
  choice: CheckChoice;
  file: string;
  from?: "on" | "off";
  after: Mode;
  changed: boolean;
  outcome: Outcome;
}

const describe = (mode: Mode) => `Checkpoint: ${mode.on ? "on" : "off"} (decided by ${mode.decidedBy})`;
const fileOf = (status: CheckpointStatus, scope: Scope) => (scope === "repo" ? status.repoFile! : status.globalFile);

/** The dry run of one switch, writing nothing. A repository switch outside a repository is refused. */
export async function previewCheckpoint(env: TuiEnv, choice: CheckChoice): Promise<CheckpointPreview> {
  const status = await loadCheckpoint(env);
  if (choice.scope === "repo" && !status.repoRoot) throw new Error("Not inside a git repository: only the global switch is available.");
  const from = choice.scope === "repo" ? status.repo : status.global;
  const after = choice.scope === "repo" ? resolveMode(choice.mode, status.global) : resolveMode(status.repo, choice.mode);
  const changed = from !== choice.mode;
  const lines = [`factory check mode ${choice.mode} --scope ${choice.scope}: ${from ?? "unset"} -> ${choice.mode}`, `After: ${describe(after)}`];
  if (status.globalProblem && choice.scope === "global") lines.push(`Warning: ${status.globalProblem}`);
  if (!changed) lines.push(`Nothing to change: the ${choice.scope} switch is already ${choice.mode}.`);
  return { choice, file: fileOf(status, choice.scope), from, after, changed, outcome: { code: 0, lines: lines.map((text) => ({ text, error: false })) } };
}

/** Switches one scope after a backup of its file, printing the backup id and the restore line, then the new status. */
export async function saveCheckpoint(env: TuiEnv, choice: CheckChoice): Promise<Outcome> {
  const status = await loadCheckpoint(env);
  if (choice.scope === "repo" && !status.repoRoot) throw new Error("Not inside a git repository: only the global switch is available.");
  const file = fileOf(status, choice.scope);
  const backupId = await env.backups.snapshot([file], `checkpoint mode ${choice.scope}`);
  const undo = `backup ${backupId} (undo: factory setup restore ${backupId})`;
  try {
    if (choice.scope === "repo") await new CheckStore(status.repoRoot!, status.globalFile).setMode(choice.mode, "repo");
    else await writeGlobalMode(status.globalFile, choice.mode);
  } catch (error) {
    // The snapshot was taken, so its id is shown even though the write did not complete.
    return { code: 1, lines: [{ text: `Checkpoint ${choice.mode} for ${choice.scope} in ${file} failed after ${undo}`, error: false }, { text: error instanceof Error ? error.message : String(error), error: true }] };
  }
  const mode = (await loadCheckpoint(env)).mode;
  const lines = [`Checkpoint ${choice.mode} stored for ${choice.scope} in ${file}, ${undo}`, describe(mode)];
  return { code: 0, lines: lines.map((text) => ({ text, error: false })) };
}
