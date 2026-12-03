import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Backups } from "./backups.ts";
import { memoryRegistered, registerMemoryInClaude, unregisterMemoryInClaude, type CommandRunner } from "./claudeMcp.ts";
import { jsonWrite, planHarness, type InstallOptions } from "./install.ts";
import { launcherInstalled, launcherStep, type LauncherEnv } from "./launcher.ts";
import { droppedComponents, isPreset, presetOnlyOnInstall, storedPreset, unknownPreset, type Preset } from "./preset.ts";
import { AGENTS, applyPlan, harnessInstalled, HARNESS_DIR, type AgentId, type Plan } from "./rules.ts";
import { DEFAULT_SETTINGS_FILE, isStyle, unknownStyle } from "./style.ts";
import { planRemoval, planUninstall, pruneEmptyFolders, type UninstallPlan } from "./uninstall.ts";

export interface SetupRun {
  /**
   * install: every requested agent. sync: only the requested agents that already have the harness. uninstall: removes
   * our content from the requested agents that have the harness.
   */
  action: "install" | "sync" | "uninstall";
  /** Comma-separated agents from --agent; every agent when absent. */
  agentList?: string;
  dryRun: boolean;
  home: string;
  backups: Backups;
  planOptions?: InstallOptions;
  /** --style (install only): mentor, neutral or none, stored in harness.json before installing so sync keeps it. */
  style?: string;
  /**
   * --preset (install only): full, minimal or rules, stored in harness.json before installing so sync keeps it. What the
   * preset leaves out is removed first, only while still ours, after a backup.
   */
  preset?: string;
  /** Whether a command is on PATH. With runCommand, turns on the Claude Code registration; absent means it is skipped. */
  hasCommand?: (command: string) => Promise<boolean>;
  /** Runs `claude mcp add`. Only the CLI passes the real runner; absent means nothing external runs. */
  runCommand?: CommandRunner;
  /**
   * The environment (PATH) and platform that turn on the `factory` launcher step, once per call after the agents. Only
   * the CLI passes the real ones; absent means no launcher is written, read or removed.
   */
  launcher?: LauncherEnv;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** `factory setup install|sync|uninstall`: plans each agent, backs up, then writes. Returns the exit code. */
export async function setupAgents(run: SetupRun): Promise<number> {
  // Both refusals come before anything is read or written.
  if (run.style !== undefined && run.action !== "install") {
    run.err(styleOnlyOnInstall(run.action));
    return 1;
  }
  if (run.style !== undefined && !isStyle(run.style)) {
    run.err(unknownStyle(run.style));
    return 1;
  }
  if (run.preset !== undefined && run.action !== "install") {
    run.err(presetOnlyOnInstall(run.action));
    return 1;
  }
  if (run.preset !== undefined && !isPreset(run.preset)) {
    run.err(unknownPreset(run.preset));
    return 1;
  }
  if (isPreset(run.preset) && run.agentList) {
    // The preset is one setting for every agent, so naming agents cannot scope it: refuse a change, before any write.
    const stored = await storedPreset(settingsFileOf(run)).catch(() => undefined);
    if (stored !== run.preset) {
      run.err(
        `--preset applies to every agent, so it cannot be combined with --agent when it would change the stored preset (${stored ?? "unreadable"}). Run factory setup install --preset ${run.preset} without --agent.`,
      );
      return 1;
    }
  }
  const requested = run.agentList ? run.agentList.split(",").map((a) => a.trim()) : [...AGENTS];
  const unknown = requested.filter((a) => !(AGENTS as readonly string[]).includes(a));
  if (unknown.length) {
    run.err(`Unknown agent(s): ${unknown.join(", ")}. Known: ${AGENTS.join(", ")}.`);
    return 1;
  }
  let agents = requested as AgentId[];
  let claudeLeftover = false;
  let launcherLeftover = false;
  if (run.action !== "install") {
    const uninstall = run.action === "uninstall";
    const installed: AgentId[] = [];
    for (const agent of agents) {
      if (await harnessInstalled(agent, run.home)) installed.push(agent);
      // A failed `claude mcp remove` leaves the server behind after our files are gone; a retry must still reach it.
      else if (uninstall && agent === "claude-code" && (await memoryRegistered(run.home))) claudeLeftover = true;
      // Only an agent the user named is worth a line; the rest are simply not theirs.
      else if (run.agentList) {
        run.out(uninstall ? `${agent}: not installed, nothing to remove` : `${agent}: not installed, skipped (install it with: factory setup install --agent ${agent})`);
      }
    }
    // A retry after the agents are gone must still reach a launcher that stayed behind.
    if (uninstall && !installed.length && !claudeLeftover && run.launcher) launcherLeftover = await launcherOnlyLeft(run);
    if (!installed.length && !claudeLeftover && !launcherLeftover) {
      run.err(
        `${run.agentList ? "None of the requested agents has" : "No agent has"} the harness installed; ${uninstall ? "nothing to remove." : "run factory setup install first."}`,
      );
      return 1;
    }
    agents = installed;
  }
  let planOptions = run.planOptions;
  if (isStyle(run.style)) {
    planOptions = { ...run.planOptions, style: run.style };
    try {
      await storeSetting(run, "style", run.style);
    } catch (error) {
      run.err(`style: not stored, nothing changed: ${error instanceof Error ? error.message : error}`);
      return 1;
    }
  }
  if (isPreset(run.preset)) {
    planOptions = { ...planOptions, preset: run.preset };
    try {
      await storeSetting(run, "preset", run.preset);
    } catch (error) {
      run.err(`preset: not stored, nothing changed: ${error instanceof Error ? error.message : error}`);
      return 1;
    }
  }
  if (run.style !== undefined && (planOptions?.preset ?? (await storedPreset(settingsFileOf(run)).catch(() => undefined))) === "minimal") {
    run.out(`style: the minimal preset installs no style; ${run.style} is stored and applies with the full or rules preset.`);
  }
  let failed = 0;
  for (const agent of agents) {
    let plan: Plan;
    let kept: string[] = [];
    let removed = false;
    try {
      if (run.action === "uninstall") ({ plan, kept } = await planUninstall(agent, run.home, planOptions));
      else {
        // What the preset leaves out goes first, so the install plan is made against what is left.
        const removal = await planDropped(run, agent, planOptions);
        if (removal) {
          kept = removal.kept;
          removed = await applyRemoval(run, agent, removal);
        }
        plan = await planHarness(agent, run.home, planOptions);
      }
    } catch (error) {
      // One agent's unreadable config never blocks the others; nothing is written for this one.
      const reason = error instanceof Error ? error.message : error;
      if (error instanceof PartialRemoval) {
        // Files are already gone: the backup id is the way back.
        run.err(`${agent}: stopped after removing what the preset leaves out: ${reason}, backup ${error.backupId} (undo: factory setup restore ${error.backupId})`);
      } else run.err(`${agent}: ${removed ? "stopped after removing what the preset leaves out" : "skipped, nothing changed"}: ${reason}`);
      failed++;
      continue;
    }
    const keptLines = kept.map((path) => `${agent}: kept modified ${path}`);
    if (!plan.writes.length) {
      run.out(`${agent}: ${run.action === "uninstall" ? "nothing to remove" : "up to date"}`);
    } else if (run.dryRun) {
      for (const w of plan.writes) run.out(`${agent}: would ${w.content === null ? "delete" : "write"} ${w.path}`);
    } else {
      const { backupId, changed } = await applyPlan(plan, run.backups);
      if (run.action === "uninstall") {
        await pruneEmptyFolders(agent, run.home, plan.writes.filter((w) => w.content === null).map((w) => w.path));
      }
      run.out(`${agent}: ${changed.length} file(s) changed, backup ${backupId} (undo: factory setup restore ${backupId})`);
    }
    keptLines.forEach((line) => run.out(line));
    if (agent === "codex" && run.action !== "uninstall") run.out(CODEX_CHECK_NOTE);
    if (agent === "claude-code" && (await claudeMemoryStep(run))) failed++;
  }
  if (claudeLeftover && (await claudeMemoryStep(run))) failed++;
  if (await launcherStepFor(run, agents)) failed++;
  return failed ? 1 : 0;
}

/** Codex has no subagent files, so it gets no check-* / check-gate subagents; this tells the user how the review runs instead. */
export const CODEX_CHECK_NOTE =
  "codex: no check-*/check-gate subagents (Codex has no subagent files); the Codex session runs each task printed by `factory check review` / `factory gate review` itself, reading only the change file the task names, then hands results back with `factory check capture` / `factory gate capture`.";

const factoryHomeOf =(run: SetupRun) => run.planOptions?.factoryHome ?? resolve(run.planOptions?.harnessDir ?? HARNESS_DIR, "..");

/** Whether our launcher is still there while no agent at all has the harness. */
async function launcherOnlyLeft(run: SetupRun): Promise<boolean> {
  for (const agent of AGENTS) if (await harnessInstalled(agent, run.home)) return false;
  return launcherInstalled(run.home, factoryHomeOf(run), run.launcher!);
}

/**
 * The `factory` launcher, once per call. Install and sync write it; uninstall removes it only when no agent keeps the
 * harness (a dry run counts the agents it lists as already removed). Returns true when it failed.
 */
async function launcherStepFor(run: SetupRun, agents: AgentId[]): Promise<boolean> {
  if (!run.launcher) return false;
  if (run.action === "uninstall") {
    for (const agent of AGENTS) if ((!run.dryRun || !agents.includes(agent)) && (await harnessInstalled(agent, run.home))) return false;
  }
  return launcherStep({ action: run.action, home: run.home, factoryHome: factoryHomeOf(run), dryRun: run.dryRun, backups: run.backups, launcher: run.launcher, out: run.out, err: run.err });
}

/** The refusal for --style on a setup subcommand other than install. */
export const styleOnlyOnInstall = (action: string) => `setup ${action} does not support --style; use it with setup install.`;

const settingsFileOf = (run: SetupRun) => run.planOptions?.settingsFile ?? DEFAULT_SETTINGS_FILE;

/** Stores one setting (the style or the preset) in harness.json, keeping every other key. */
async function storeSetting(run: SetupRun, key: "style" | "preset", value: string): Promise<void> {
  await storeHarnessSetting({ file: settingsFileOf(run), backups: run.backups, dryRun: run.dryRun, out: run.out }, key, value, (settings) => ({
    ...settings,
    [key]: value,
  }));
}

/** Where a harness.json change goes and how it reports: setup's --style and --preset, and the config UI's model editor. */
export interface HarnessSettingTarget {
  file: string;
  backups: Backups;
  dryRun: boolean;
  out: (line: string) => void;
}

/**
 * The one writer of harness.json: merges a change into it, keeping every other key, backed up like any setup write, and
 * prints the restore line. A dry run only says what it would store. Returns whether the file changes (or would change);
 * a file that is not plain JSON is refused before anything is written.
 */
export async function storeHarnessSetting(
  target: HarnessSettingTarget,
  key: string,
  value: string,
  merge: (settings: Record<string, any>) => Record<string, any>,
): Promise<boolean> {
  const { file } = target;
  const writes = await jsonWrite(file, merge);
  if (!writes.length) return false;
  if (target.dryRun) {
    target.out(`${key}: would store ${value} in ${file}`);
    return true;
  }
  const backupId = await target.backups.snapshot([file], `harness ${key}`);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, writes[0]!.content!);
  target.out(`${key}: ${value} stored in ${file}, backup ${backupId} (undo: factory setup restore ${backupId})`);
  return true;
}

/**
 * The removal of what the preset (the new one, or the stored one) leaves out, with the uninstall logic: only content
 * that is still ours. Undefined for full, which leaves nothing out.
 */
async function planDropped(run: SetupRun, agent: AgentId, options: SetupRun["planOptions"]): Promise<(UninstallPlan & { preset: Preset }) | undefined> {
  const preset = options?.preset ?? (await storedPreset(settingsFileOf(run)));
  const drop = droppedComponents(preset);
  if (!drop.size) return undefined;
  return { ...(await planRemoval(agent, run.home, options ?? {}, drop)), preset };
}

/** A removal that failed after its backup was taken, so some files may already be gone. */
class PartialRemoval extends Error {
  readonly backupId: string;
  constructor(backupId: string, message: string) {
    super(message);
    this.backupId = backupId;
  }
}

/** Lists (dry run) or applies the removal, backed up first like every setup write. Returns whether anything changed. */
async function applyRemoval(run: SetupRun, agent: AgentId, removal: UninstallPlan & { preset: Preset }): Promise<boolean> {
  const { writes } = removal.plan;
  if (!writes.length) return false;
  if (run.dryRun) {
    for (const w of writes) run.out(`${agent}: would remove ${w.content === null ? "" : "entries from "}${w.path}`);
    return false;
  }
  // applyPlan takes the snapshot before its first write; remember the id so a failure partway can still name it.
  let taken: string | undefined;
  const recorder = Object.create(run.backups, {
    snapshot: {
      value: async (...args: Parameters<Backups["snapshot"]>) => (taken = await run.backups.snapshot(...args)),
    },
  }) as Backups;
  let applied: Awaited<ReturnType<typeof applyPlan>>;
  try {
    applied = await applyPlan(removal.plan, recorder);
  } catch (error) {
    if (taken === undefined) throw error;
    throw new PartialRemoval(taken, error instanceof Error ? error.message : String(error));
  }
  const { backupId, changed } = applied;
  await pruneEmptyFolders(agent, run.home, writes.filter((w) => w.content === null).map((w) => w.path));
  run.out(
    `${agent}: preset ${removal.preset} removed what it leaves out, ${changed.length} file(s) changed, backup ${backupId} (undo: factory setup restore ${backupId})`,
  );
  return true;
}

/**
 * Claude Code keeps user MCP servers in ~/.claude.json, so the memory server goes in through its own CLI. The real
 * commands are opt-in: without both hasCommand and runCommand (only the CLI passes them) this step runs nothing, so a
 * caller or test that forgets them can never touch the user's real Claude Code config. Install and sync register the
 * server; uninstall removes it; nothing else ever reaches `claude`.
 */
function claudeMemoryStep(run: SetupRun): Promise<boolean> {
  if (!run.hasCommand || !run.runCommand) return Promise.resolve(false);
  const step = run.action === "uninstall" ? unregisterMemoryInClaude : run.action === "install" || run.action === "sync" ? registerMemoryInClaude : undefined;
  if (!step) return Promise.resolve(false);
  // The same factory checkout planHarness points the other agents at.
  return step({
    home: run.home,
    factoryHome: factoryHomeOf(run),
    dryRun: run.dryRun,
    backups: run.backups,
    hasCommand: run.hasCommand,
    runCommand: run.runCommand,
    out: run.out,
    err: run.err,
  });
}
