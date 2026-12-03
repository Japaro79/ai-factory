import type { PhaseRunResult } from "../application/phaseRunner.ts";
import { resolvePhase } from "../application/phaseRunner.ts";
import { approvePlan, loadPlan, revisePlan, startPlan, type PlanDeps } from "../application/planSession.ts";
import type { AuditLog, PhaseStateStore, PlanStore, Planner } from "../application/ports.ts";
import type { HumanDecision, PhaseRunState } from "../domain/phases.ts";
import type { PlanRecord, Platform } from "../domain/plan.ts";
import type { ProjectEntry, ProjectRegistry } from "../adapters/projectRegistry.ts";

export interface PlanSummary {
  id: string;
  platform: Platform;
  status: string;
  versions: number;
  approvedVersion: number | null;
}

/** What the panel can do. The server validates every input with zod before calling it; implementations throw on a refusal. */
export interface PanelActions {
  listPlans(): Promise<PlanSummary[]>;
  getPlan(id: string): Promise<PlanRecord>;
  newIdea(input: { text: string; platform: Platform; dryRun: boolean }): Promise<PlanRecord>;
  revisePlan(input: { id: string; text: string; dryRun: boolean }): Promise<PlanRecord>;
  approvePlan(input: { id: string; version?: number }): Promise<PlanRecord>;
  listProjects(): Promise<Array<{ name: string; repoPath: string }>>;
  /** Starts the pipeline for the project in the background and returns at once. */
  requestChange(input: { project: string; text: string }): Promise<{ started: true }>;
  phaseStatus(project: string): Promise<PhaseRunState | null>;
  resolvePhase(input: { project: string; phaseId: string; decision: HumanDecision }): Promise<PhaseRunResult>;
}

export interface LocalActionsDeps {
  plans: PlanStore;
  registry: ProjectRegistry;
  phaseStore: PhaseStateStore;
  /** The offline planner when `dryRun`, the Claude one otherwise. */
  planner(opts: { dryRun: boolean }): Planner | Promise<Planner>;
  auditFor(project: ProjectEntry): AuditLog;
  /** Starts `factory <args>` as a detached child of this runtime, without a shell. */
  spawnFactory(args: string[]): void;
  memory?: PlanDeps["memory"];
}

/** The real panel actions, built from the same use cases and adapters the CLI uses. */
export function localActions(deps: LocalActionsDeps): PanelActions {
  const project = async (name: string): Promise<ProjectEntry> => {
    const found = (await deps.registry.list()).find((p) => p.name === name);
    if (!found) throw new Error(`Unknown project "${name}". Register it with: factory add --repo <path>`);
    return found;
  };
  const planDeps = async (dryRun: boolean): Promise<PlanDeps> => ({ store: deps.plans, planner: await deps.planner({ dryRun }), memory: dryRun ? undefined : deps.memory });
  return {
    listPlans: async () =>
      (await deps.plans.list()).map((r) => ({ id: r.id, platform: r.platform, status: r.status, versions: r.versions.length, approvedVersion: r.approvedVersion ?? null })),
    getPlan: (id) => loadPlan(deps.plans, id),
    newIdea: async ({ text, platform, dryRun }) => startPlan({ idea: text, platform }, await planDeps(dryRun)),
    revisePlan: async ({ id, text, dryRun }) => revisePlan({ id, feedback: text }, await planDeps(dryRun)),
    approvePlan: ({ id, version }) => approvePlan({ id, version }, { store: deps.plans }),
    listProjects: async () => (await deps.registry.list()).map((p) => ({ name: p.name, repoPath: p.repoPath })),
    requestChange: async ({ project: name, text }) => {
      await project(name); // only registered projects
      // One argument: a text that starts with a dash must stay the value of --text, not look like an option.
      deps.spawnFactory(["run", "--project", name, `--text=${text}`, "--no-dashboard"]);
      return { started: true };
    },
    phaseStatus: async (name) => (await deps.phaseStore.load((await project(name)).repoPath)) ?? null,
    resolvePhase: async ({ project: name, phaseId, decision }) => {
      const entry = await project(name);
      return resolvePhase(entry.repoPath, phaseId, decision, { store: deps.phaseStore, audit: deps.auditFor(entry) });
    },
  };
}
