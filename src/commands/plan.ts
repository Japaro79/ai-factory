import { loadPlan, approvePlan, revisePlan, startPlan, type PlanDeps } from "../application/planSession.ts";
import type { Planner } from "../application/ports.ts";
import { findVersion, isPlatform, latestVersion, PLATFORMS, renderPlanMarkdown, type PlanRecord } from "../domain/plan.ts";

export const PLAN_USAGE = `factory plan new --platform <pc|mobile|both> --text "<idea>" [--dry-run] [--json]
factory plan revise <id> --text "<feedback>" [--dry-run] [--json]
factory plan approve <id> [--version N]
factory plan show <id> [--version N] [--json]
factory plan list [--json]`;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_PLANNER_MODEL = "claude-opus-5-5";
export const DEFAULT_PLANNER_EFFORT = "high";

export interface PlanArgs {
  action?: string;
  id?: string;
  platform?: string;
  text?: string;
  /** Raw `--version` value; validated here. */
  version?: string;
  dryRun: boolean;
  json: boolean;
  model?: string;
  effort?: string;
}

export interface PlanCommandDeps extends Omit<PlanDeps, "planner"> {
  /** Builds the planner: the offline one for --dry-run, the Claude one otherwise. */
  planner(opts: { dryRun: boolean; model: string; effort: (typeof EFFORTS)[number] }): Planner | Promise<Planner>;
}

export interface CommandResult {
  code: number;
  output: string;
  stderr: boolean;
}

const fail = (message: string): CommandResult => ({ code: 1, output: message, stderr: true });
const ok = (output: string): CommandResult => ({ code: 0, output, stderr: false });

function parseVersion(raw: string | undefined): number | undefined | Error {
  if (raw === undefined) return undefined;
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : new Error(`--version must be a positive whole number, got "${raw}".`);
}

function show(record: PlanRecord, version: number, json: boolean): string {
  if (json) return JSON.stringify({ id: record.id, status: record.status, version, plan: findVersion(record, version)!.plan }, null, 2);
  return [`Plan ${record.id}  v${version}  (${record.approvedVersion ? `approved v${record.approvedVersion}` : record.status})`, "", renderPlanMarkdown(record, version)].join("\n");
}

/** `factory plan new|revise|approve|show|list`: plan an app in text until it is approved. */
export async function planCommand(args: PlanArgs, deps: PlanCommandDeps): Promise<CommandResult> {
  const { action } = args;
  try {
    const version = parseVersion(args.version);
    if (version instanceof Error) return fail(version.message);
    if (version !== undefined && action !== "approve" && action !== "show") return fail(`plan ${action} does not take --version.`);
    const effort = args.effort ?? DEFAULT_PLANNER_EFFORT;
    if (!(EFFORTS as readonly string[]).includes(effort)) return fail(`--effort must be one of ${EFFORTS.join(", ")}.`);
    const model = args.model ?? DEFAULT_PLANNER_MODEL;
    const planDeps = async (): Promise<PlanDeps> => ({ ...deps, planner: await deps.planner({ dryRun: args.dryRun, model, effort: effort as (typeof EFFORTS)[number] }) });
    const needId = () => (args.id ? undefined : fail(`plan ${action} needs a plan id. List them with: factory plan list`));

    if (action === "new") {
      if (!isPlatform(args.platform)) return fail(`plan new needs --platform <${PLATFORMS.join("|")}>${args.platform ? `, got "${args.platform}"` : ""}.`);
      if (!args.text?.trim()) return fail('plan new needs --text "<idea>" (not empty).');
      const record = await startPlan({ idea: args.text, platform: args.platform }, await planDeps());
      return ok(show(record, 1, args.json));
    }
    if (action === "revise") {
      const missing = needId();
      if (missing) return missing;
      if (!args.text?.trim()) return fail('plan revise needs --text "<feedback>" (not empty).');
      const record = await revisePlan({ id: args.id!, feedback: args.text }, await planDeps());
      return ok(show(record, latestVersion(record).version, args.json));
    }
    if (action === "approve") {
      const missing = needId();
      if (missing) return missing;
      const record = await approvePlan({ id: args.id!, version }, deps);
      return ok(`Plan ${record.id} approved (v${record.approvedVersion}).`);
    }
    if (action === "show") {
      const missing = needId();
      if (missing) return missing;
      const record = await loadPlan(deps.store, args.id!);
      const shown = version ?? latestVersion(record).version;
      if (!findVersion(record, shown)) return fail(`Plan ${record.id} has no version ${shown}.`);
      return ok(show(record, shown, args.json));
    }
    if (action === "list") {
      const records = await deps.store.list();
      if (args.json) return ok(JSON.stringify(records.map((r) => ({ id: r.id, platform: r.platform, status: r.status, versions: r.versions.length, approvedVersion: r.approvedVersion ?? null })), null, 2));
      if (!records.length) return ok('No plans yet. Start one with: factory plan new --platform <pc|mobile|both> --text "<idea>"');
      return ok(records.map((r) => `${r.id}  ${r.platform.padEnd(6)} ${r.status.padEnd(8)} ${r.versions.length} version(s)`).join("\n"));
    }
    return fail(`plan needs "new", "revise", "approve", "show" or "list".\n\n${PLAN_USAGE}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
