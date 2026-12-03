import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ShellCommandExecutor } from "../adapters/commandExecutor.ts";
import { FsFileProbe } from "../adapters/fileProbe.ts";
import { ProjectRegistry, runsDirFor } from "../adapters/projectRegistry.ts";
import { ShellChecks } from "../adapters/shellChecks.ts";
import { deliver } from "../application/deliver.ts";
import type { AuditEvent, AuditLog, CommandExecutor } from "../application/ports.ts";
import { loadConfig, resolveDelivery } from "../config.ts";

export interface CommandResult {
  code: number;
  output: string;
  stderr: string;
}

export interface DeliverOptions {
  project?: string;
  config?: string;
  json?: boolean;
}

export interface DeliverDeps {
  registry?: ProjectRegistry;
  executor?: CommandExecutor;
  now?: () => Date;
}

/** Same JSON lines as `JsonlAudit` (<runs dir>/<task id>.jsonl), without printing: this command owns stdout. */
class QuietAudit implements AuditLog {
  constructor(private readonly dir: string) {}
  async record(event: AuditEvent): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, `${event.taskId}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, "utf8");
  }
}

/** `factory deliver --project <name> [--json]`: tests, smoke, README, then (only when all green) the installable builds. */
export async function deliverCommand(options: DeliverOptions, deps: DeliverDeps = {}): Promise<CommandResult> {
  let configPath: string;
  if (options.project) {
    const registry = deps.registry ?? new ProjectRegistry();
    const project = await registry.find(options.project);
    if (!project) {
      const names = (await registry.list()).map((p) => p.name).join(", ") || "none";
      return { code: 1, output: "", stderr: `Unknown project "${options.project}". Registered: ${names}.\n` };
    }
    configPath = project.configPath;
  } else if (options.config) {
    configPath = resolve(options.config);
  } else {
    return { code: 1, output: "", stderr: "deliver needs --project <name> or --config <path>. Registered projects: factory projects\n" };
  }
  const config = await loadConfig(configPath);
  const taskId = `delivery-${(deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-")}`;
  const runsDir = runsDirFor(configPath);
  const result = await deliver(
    { repoPath: config.target.repoPath, delivery: resolveDelivery(config), taskId },
    {
      checks: new ShellChecks(config.checks.commands, config.checks.timeoutMinutes * 60_000),
      executor: deps.executor ?? new ShellCommandExecutor(),
      files: new FsFileProbe(),
      audit: new QuietAudit(runsDir),
    },
  );
  const code = result.status === "delivered" ? 0 : 1;
  if (options.json) return { code, output: `${JSON.stringify({ taskId, runsDir, ...result }, null, 2)}\n`, stderr: "" };
  const lines = result.steps.map((s) => `${s.outcome === "ok" ? "ok  " : s.outcome === "error" ? "FAIL" : "info"} ${s.name}: ${s.detail.split("\n")[0]}`);
  lines.push(`Delivery: ${result.status}`, ...result.artifacts.map((a) => `Artifact: ${a}`), `Audit: ${join(runsDir, `${taskId}.jsonl`)}`);
  return { code, output: `${lines.join("\n")}\n`, stderr: "" };
}
