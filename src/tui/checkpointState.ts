import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { CheckStore, DEFAULT_GLOBAL_SETTINGS, readGlobalMode, resolveMode, writeGlobalMode, type Mode } from "../checkpoint/store.ts";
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
  /** The git root of the directory `factory config` started in, and the file its switch lives in; none outside a repository. */
  repoRoot?: string;
  repoFile?: string;
}

const valid = (value: string | undefined): "on" | "off" | undefined => (value === "on" || value === "off" ? value : undefined);
const globalFileOf = (env: TuiEnv) => env.checkSettings ?? DEFAULT_GLOBAL_SETTINGS;

/** The git root of `cwd`, or undefined outside a repository. */
async function gitRoot(cwd: string): Promise<string | undefined> {
  try {
    return (await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], { cwd })).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The switches the status offers: global on and off, then, inside a repository, that repository's on and off. */
export function checkChoices(status: CheckpointStatus): CheckChoice[] {
  const scopes: Scope[] = status.repoRoot ? ["global", "repo"] : ["global"];
  return scopes.flatMap((scope) => (["on", "off"] as const).map((mode) => ({ scope, mode })));
}

/** The effective mode, its source and both values, read like `factory check mode status`; never writes. */
export async function loadCheckpoint(env: TuiEnv): Promise<CheckpointStatus> {
  const globalFile = globalFileOf(env);
  const repoRoot = await gitRoot(env.cwd ?? process.cwd());
  if (!repoRoot) {
    const global = await readGlobalMode(globalFile);
    return { mode: resolveMode(undefined, global), global: valid(global), globalFile };
  }
  const store = new CheckStore(repoRoot, globalFile);
  const { repo, global } = await store.scopes();
  return { mode: resolveMode(repo, global), global: valid(global), repo: valid(repo), globalFile, repoRoot, repoFile: join(store.dir, "mode") };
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
  if (!changed) lines.push(`Nothing to change: the ${choice.scope} switch is already ${choice.mode}.`);
  return { choice, file: fileOf(status, choice.scope), from, after, changed, outcome: { code: 0, lines: lines.map((text) => ({ text, error: false })) } };
}

/** Switches one scope after a backup of its file, printing the backup id and the restore line, then the new status. */
export async function saveCheckpoint(env: TuiEnv, choice: CheckChoice): Promise<Outcome> {
  const status = await loadCheckpoint(env);
  if (choice.scope === "repo" && !status.repoRoot) throw new Error("Not inside a git repository: only the global switch is available.");
  const file = fileOf(status, choice.scope);
  const backupId = await env.backups.snapshot([file], `checkpoint mode ${choice.scope}`);
  if (choice.scope === "repo") await new CheckStore(status.repoRoot!, status.globalFile).setMode(choice.mode, "repo");
  else await writeGlobalMode(status.globalFile, choice.mode);
  const mode = (await loadCheckpoint(env)).mode;
  const lines = [`Checkpoint ${choice.mode} stored for ${choice.scope} in ${file}, backup ${backupId} (undo: factory setup restore ${backupId})`, describe(mode)];
  return { code: 0, lines: lines.map((text) => ({ text, error: false })) };
}
