import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isBuildActive, processAlive, recordBuild } from "../application/buildStatus.ts";
import { OWNER_RULE } from "../application/createProject.ts";
import type { PhaseRunResult } from "../application/phaseRunner.ts";
import { advisePhase, resolvePhase } from "../application/phaseRunner.ts";
import { approvePlan, loadPlan, revisePlan, startPlan, type PlanDeps } from "../application/planSession.ts";
import type { AuditLog, BuildStatus, BuildStatusStore, Merger, PhaseAdvisor, PullRequestReader, PullRequestView, PhaseStateStore, PlanStore, Planner } from "../application/ports.ts";
import type { HumanDecision, PhaseRunState } from "../domain/phases.ts";
import type { PlanRecord, Platform } from "../domain/plan.ts";
import { validateProjectName } from "../domain/scaffold.ts";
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
  /** The plan with its build progress (`null` when no build was started). */
  getPlan(id: string): Promise<PlanRecord & { build?: (BuildStatus & { running: boolean }) | null }>;
  newIdea(input: { text: string; platform: Platform; dryRun: boolean }): Promise<PlanRecord>;
  revisePlan(input: { id: string; text: string; dryRun: boolean }): Promise<PlanRecord>;
  approvePlan(input: { id: string; version?: number }): Promise<PlanRecord>;
  listProjects(): Promise<Array<{ name: string; repoPath: string }>>;
  /** Starts the pipeline for the project in the background and returns at once. */
  requestChange(input: { project: string; text: string }): Promise<{ started: true }>;
  phaseStatus(project: string): Promise<PhaseRunState | null>;
  resolvePhase(input: { project: string; phaseId: string; decision: HumanDecision; answer?: string }): Promise<PhaseRunResult>;
  /** Asks the factory again for advice on a waiting phase, with the owner's draft answer; a failed call is saved, not thrown. */
  advisePhase(input: { project: string; phaseId: string; draft?: string }): Promise<PhaseRunState>;
  /** A waiting phase's pull request, with the commit that was reviewed (`null` when the phase predates it). */
  phasePullRequest(input: { project: string; phaseId: string }): Promise<PullRequestView & { reviewedSha: string | null }>;
  /** Starts `factory create <id> ... --run-phases` in the background for an approved plan and returns at once. */
  buildApp(input: { id: string; name: string; parent: string; owner: string }): Promise<{ started: true }>;
}

export interface LocalActionsDeps {
  plans: PlanStore;
  registry: ProjectRegistry;
  phaseStore: PhaseStateStore;
  build: BuildStatusStore;
  /** The offline planner when `dryRun`, the Claude one otherwise. */
  planner(opts: { dryRun: boolean }): Planner | Promise<Planner>;
  /** The advisor for a waiting phase (one capped AI call). */
  advisor(): PhaseAdvisor | Promise<PhaseAdvisor>;
  auditFor(project: ProjectEntry): AuditLog;
  /** Starts `factory <args>` as a detached child of this runtime, without a shell. */
  spawnFactory(args: string[]): void;
  /** Merges a waiting phase's pull request when the owner decides `merge`; without it that decision is refused. */
  merger?: Merger;
  /** Reads a phase's pull request for the owner to review in the panel. */
  prReader?: PullRequestReader;
  memory?: PlanDeps["memory"];
}

/** The real panel actions, built from the same use cases and adapters the CLI uses. */
export function localActions(deps: LocalActionsDeps): PanelActions {
  const project = async (name: string): Promise<ProjectEntry> => {
    const found = (await deps.registry.list()).find((p) => p.name === name);
    if (!found) throw new Error(`Unknown project "${name}". Register it with: factory add --repo <path>`);
    return found;
  };
  /** Plans whose build request is being handled right now, in this panel process. */
  const claimed = new Set<string>();
  const planDeps = async (dryRun: boolean): Promise<PlanDeps> => ({ store: deps.plans, planner: await deps.planner({ dryRun }), memory: dryRun ? undefined : deps.memory });
  return {
    listPlans: async () =>
      (await deps.plans.list()).map((r) => ({ id: r.id, platform: r.platform, status: r.status, versions: r.versions.length, approvedVersion: r.approvedVersion ?? null })),
    getPlan: async (id) => {
      const plan = await loadPlan(deps.plans, id);
      const build = await deps.build.load(id);
      // `running` is whether the build process is really alive, so the panel stops waiting for one that died.
      return { ...plan, build: build ? { ...build, running: isBuildActive(build, { isAlive: processAlive }) } : null };
    },
    newIdea: async ({ text, platform, dryRun }) => startPlan({ idea: text, platform }, await planDeps(dryRun)),
    revisePlan: async ({ id, text, dryRun }) => revisePlan({ id, feedback: text }, await planDeps(dryRun)),
    approvePlan: ({ id, version }) => approvePlan({ id, version }, { store: deps.plans }),
    listProjects: async () => (await deps.registry.list()).map((p) => ({ name: p.name, repoPath: p.repoPath })),
    requestChange: async ({ project: name, text }) => {
      await project(name); // only registered projects
      // One argument: a text that starts with a dash must stay the value of --text, not look like an option.
      deps.spawnFactory(["run", "--project", name, `--text=${text}`, "--no-dashboard"]);
      return { started: true as const };
    },
    phaseStatus: async (name) => (await deps.phaseStore.load((await project(name)).repoPath)) ?? null,
    resolvePhase: async ({ project: name, phaseId, decision, answer }) => {
      const entry = await project(name);
      const result = await resolvePhase(entry.repoPath, phaseId, decision, { store: deps.phaseStore, audit: deps.auditFor(entry), merger: deps.merger }, answer);
      // The decision unblocks the run: build the phases that are left, as `factory phases run` would.
      if (result.status === "pending") deps.spawnFactory(["phases", "run", "--project", name]);
      return result;
    },
    advisePhase: async ({ project: name, phaseId, draft }) => {
      const entry = await project(name);
      return advisePhase(entry.repoPath, phaseId, { store: deps.phaseStore, audit: deps.auditFor(entry), advisor: await deps.advisor(), plans: deps.plans }, draft);
    },
    phasePullRequest: async ({ project: name, phaseId }) => {
      const entry = await project(name);
      const phase = (await deps.phaseStore.load(entry.repoPath))?.phases.find((p) => p.id === phaseId);
      if (!phase) throw new Error(`The plan has no phase "${phaseId}".`);
      if (!phase.prUrl) throw new Error(`Phase "${phaseId}" has no pull request.`);
      if (!deps.prReader) throw new Error("No pull request reader is configured.");
      return { ...(await deps.prReader.read(phase.prUrl)), reviewedSha: phase.headSha ?? null };
    },
    buildApp: async ({ id, name, parent, owner }) => {
      // Claimed before the first await, so two requests at once cannot both pass the running-build check.
      if (claimed.has(id)) throw new Error(`A build for plan ${id} is already running.`);
      claimed.add(id);
      try {
        return await startBuild(id, name, parent, owner);
      } finally {
        claimed.delete(id);
      }
    },
  };

  async function startBuild(id: string, name: string, parent: string, owner: string) {
      const record = await loadPlan(deps.plans, id);
      if (record.status !== "approved") throw new Error(`Plan ${id} is not approved yet; approve it before creating the app.`);
      if (isBuildActive(await deps.build.load(id), { isAlive: processAlive })) throw new Error(`A build for plan ${id} is already running.`);
      validateProjectName(name);
      if (!OWNER_RULE.test(owner)) throw new Error(`Invalid GitHub owner "${owner}".`);
      if (!isAbsolute(parent)) throw new Error("The parent folder must be an absolute path.");
      if (!(await stat(parent).then((s) => s.isDirectory(), () => false))) throw new Error(`The parent folder ${parent} must be an existing folder.`);
      await recordBuild(deps.build, id, { status: "starting", project: name });
      try {
        deps.spawnFactory(["create", id, "--name", name, "--parent", parent, "--owner", owner, "--run-phases"]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await recordBuild(deps.build, id, { status: "failed", error: message });
        throw new Error(message);
      }
      return { started: true as const };
  }
}
