import { addVersion, approve, findVersion, latestVersion, planId, validatePlan, type Plan, type PlanRecord, type Platform } from "../domain/plan.ts";
import { BUILDABLE_STACKS, isBuildableStack } from "../domain/scaffold.ts";
import type { Lesson } from "../domain/types.ts";
import { AgentFailure, type AgentResult, type AuditLog, type Memory, type PlanStore, type Planner } from "./ports.ts";

export interface PlanDeps {
  planner: Planner;
  store: PlanStore;
  audit?: AuditLog;
  /** Lessons from other projects, recalled before planning (S4). A failure to recall never stops the plan. */
  memory?: Memory;
  now?: () => Date;
}

const RECALL_LIMIT = 5;

async function record(deps: Pick<PlanDeps, "audit">, id: string, step: string, outcome: "ok" | "error", extra: { model?: string; costUsd?: number; detail?: unknown }) {
  try {
    await deps.audit?.record({ taskId: id, step, outcome, ...extra });
  } catch {
    // Auditing is best effort: it never decides whether a plan is stored.
  }
}

async function recall(deps: PlanDeps, idea: string): Promise<Lesson[]> {
  if (!deps.memory) return [];
  try {
    return await deps.memory.recall({ text: idea, stack: "any", limit: RECALL_LIMIT });
  } catch {
    return [];
  }
}

/** Runs one planner call; its output is validated before anything is stored, and a failure stores nothing. */
async function checked(deps: PlanDeps, id: string, step: string, platform: Platform, call: () => Promise<AgentResult<Plan>>): Promise<Plan> {
  let result: AgentResult<Plan>;
  try {
    result = await call();
  } catch (error) {
    await record(deps, id, step, "error", { costUsd: error instanceof AgentFailure ? error.costUsd : 0, detail: String(error) });
    throw error;
  }
  try {
    validatePlan(result.output, platform);
  } catch (error) {
    await record(deps, id, step, "error", { model: result.model, costUsd: result.costUsd, detail: String(error) });
    throw error;
  }
  await record(deps, id, step, "ok", { model: result.model, costUsd: result.costUsd });
  return result.output;
}

/** Creates plan v1 from the idea and the platform. */
export async function startPlan(input: { idea: string; platform: Platform }, deps: PlanDeps): Promise<PlanRecord> {
  const now = deps.now ?? (() => new Date());
  const idea = input.idea.trim();
  const base = planId(idea, now());
  let id = base;
  for (let n = 2; await deps.store.load(id); n++) id = `${base}-${n}`;
  const lessons = await recall(deps, idea);
  const plan = await checked(deps, id, "plan-propose", input.platform, () => deps.planner.propose({ idea, platform: input.platform, lessons }));
  const draft: PlanRecord = { id, idea, platform: input.platform, status: "draft", versions: [] };
  const saved = addVersion(draft, plan, idea, now());
  await deps.store.save(saved);
  return saved;
}

/** Adds the next version from the user's feedback; an approved plan cannot be revised. */
export async function revisePlan(input: { id: string; feedback: string }, deps: PlanDeps): Promise<PlanRecord> {
  const now = deps.now ?? (() => new Date());
  const current = await loadPlan(deps.store, input.id);
  if (current.status === "approved") throw new Error(`Plan ${current.id} is already approved; it cannot be revised.`);
  const feedback = input.feedback.trim();
  const lessons = await recall(deps, current.idea);
  const plan = await checked(deps, current.id, "plan-revise", current.platform, () =>
    deps.planner.revise({
      idea: current.idea,
      platform: current.platform,
      current: latestVersion(current).plan,
      feedback,
      history: current.versions.slice(1).map((v) => v.request),
      lessons,
    }),
  );
  const saved = addVersion(current, plan, feedback, now());
  await deps.store.save(saved);
  return saved;
}

/** Approves a version (the latest by default). */
export async function approvePlan(input: { id: string; version?: number }, deps: Omit<PlanDeps, "planner">): Promise<PlanRecord> {
  const saved = approve(await loadPlan(deps.store, input.id), input.version);
  const stack = findVersion(saved, saved.approvedVersion!)!.plan.stack.name;
  if (!isBuildableStack(stack)) {
    const names = BUILDABLE_STACKS.map((s) => s.name).join(", ");
    throw new Error(
      `Plan ${saved.id} v${saved.approvedVersion} uses the stack "${stack}", which the factory cannot build yet (it builds: ${names}). ` +
        `Ask for one of them with: factory plan revise ${saved.id} --text "<feedback>"`,
    );
  }
  await deps.store.save(saved);
  await record(deps, saved.id, "plan-approve", "ok", { detail: { version: saved.approvedVersion } });
  return saved;
}

export async function loadPlan(store: PlanStore, id: string): Promise<PlanRecord> {
  const found = await store.load(id);
  if (!found) throw new Error(`Unknown plan "${id}". List them with: factory plan list`);
  return found;
}
