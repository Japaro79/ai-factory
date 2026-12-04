import {
  adviceProblem,
  initialState,
  mergeDecision,
  nextPhase,
  resolveDecision,
  runStatus,
  updatePhase,
  type HumanDecision,
  type PhaseRunState,
  type PhaseState,
  type PhaseRunStatus,
} from "../domain/phases.ts";
import { findVersion, type PlanRecord } from "../domain/plan.ts";
import type { TaskOutcome } from "../domain/types.ts";
import { AgentFailure, type AuditEvent, type AuditLog, type Merger, type PhaseAdvisor, type PhaseStateStore, type PhaseTaskRunner, type PlanStore } from "./ports.ts";

export interface PhaseRunnerDeps {
  tasks: PhaseTaskRunner;
  merger: Merger;
  store: PhaseStateStore;
  audit: AuditLog;
  repoPath: string;
  now?: () => Date;
  /** When set, a phase that stops for the owner gets the factory's advice on its causes. */
  advisor?: PhaseAdvisor;
}

export interface PhaseRunResult {
  status: PhaseRunStatus;
  state: PhaseRunState;
  /** The phase the owner decided while its advice was prepared: what follows is another run's to report. */
  superseded?: string;
}

const auditId = (state: PhaseRunState, phaseId: string) => `phase-${state.planId}-${phaseId}`;

/**
 * Builds the phases of an approved plan one after another through the existing pipeline. A phase is merged only when
 * `mergeDecision` (code, never an agent) allows it; otherwise the run stops with that phase `waiting-human`, its
 * reason and PR saved, and waits for `resolvePhase`.
 */
export async function runPhases(input: { record: PlanRecord }, deps: PhaseRunnerDeps): Promise<PhaseRunResult> {
  const { record } = input;
  const { tasks, merger, store, audit, repoPath } = deps;
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  if (record.status !== "approved" || record.approvedVersion === undefined) {
    throw new Error(`Plan ${record.id} is not approved; approve it before building the phases.`);
  }
  const plan = findVersion(record, record.approvedVersion)!.plan;

  const saved = await store.load(repoPath);
  let state = saved;
  if (state && (state.planId !== record.id || state.planVersion !== record.approvedVersion)) {
    throw new Error(`The phases in ${repoPath} belong to plan ${state.planId} v${state.planVersion}, not ${record.id} v${record.approvedVersion}.`);
  }
  state ??= initialState(record, record.approvedVersion, now());
  if (!saved) await store.save(repoPath, state);
  // A phase left running means a run died halfway: its PR may exist, so a human decides instead of a blind rerun.
  for (const p of state.phases.filter((x) => x.status === "running")) {
    const reason = "interrupted: a previous run did not finish this phase";
    state = updatePhase(state, p.id, { status: "waiting-human", reason, reasons: [reason] }, now());
    await store.save(repoPath, state);
  }

  for (let phase = nextPhase(state); phase; phase = nextPhase(state)) {
    const spec = plan.phases.find((p) => p.id === phase!.id)!;
    // The owner's answer to the last stop goes with the phase, so the next spec and build follow it.
    const answer = phase.answer ? { answer: { text: phase.answer.text, reasons: phase.answer.reasons } } : {};
    state = updatePhase(state, phase.id, { status: "running", reason: undefined, reasons: undefined, advice: undefined, adviceError: undefined }, now());
    await store.save(repoPath, state);

    let outcome: TaskOutcome;
    try {
      outcome = await tasks.run({ id: spec.id, title: spec.title, goal: spec.goal, tasks: spec.tasks, ...answer });
    } catch (error) {
      outcome = { status: "failed", reason: errorText(error), costUsd: 0 };
    }
    const facts =
      outcome.status === "pr-opened"
        ? { prUrl: outcome.prUrl, risk: outcome.risk.level, rounds: outcome.rounds, costUsd: outcome.costUsd }
        : { costUsd: outcome.costUsd };

    const decision = mergeDecision(outcome);
    let reason = decision.merge ? undefined : decision.reason;
    let reasons = decision.merge ? undefined : decision.reasons;
    if (decision.merge) {
      try {
        const opened = outcome as Extract<TaskOutcome, { status: "pr-opened" }>;
        await merger.merge(opened.prUrl, opened.headSha);
      } catch (error) {
        reason = `the merge failed: ${errorText(error)}`;
        reasons = [reason];
      }
    }
    state = updatePhase(state, phase.id, reason === undefined ? { ...facts, status: "merged" } : { ...facts, status: "waiting-human", reason, reasons }, now());
    await store.save(repoPath, state);
    await audit.record({
      taskId: auditId(state, phase.id),
      step: reason === undefined ? "phase:merged" : "phase:waiting-human",
      outcome: reason === undefined ? "ok" : "info",
      costUsd: outcome.costUsd,
      detail: { ...facts, reason },
    });
    if (reason !== undefined) {
      if (deps.advisor) {
        // The advice is best effort: nothing in it may fail the run, whose phase already waits with its causes.
        try {
          const advised = await advise(state, record, phase.id, { ...deps, advisor: deps.advisor });
          // Superseded only when the owner decided the phase; newer advice from a re-ask leaves it waiting as before.
          const now = advised.state.phases.find((p) => p.id === phase.id);
          if (advised.dropped && now?.status !== "waiting-human") return { status: runStatus(advised.state), state: advised.state, superseded: phase.id };
          state = advised.state;
        } catch {
          // The phase stays waiting-human as saved above; the panel shows the plain causes.
        }
      }
      break;
    }
  }
  return { status: runStatus(state), state };
}

/**
 * The human's decision for a phase that is waiting: merged by hand, retry, or skip. Only a waiting phase can be resolved.
 * A retry may carry the owner's answer to the causes that stopped it.
 */
export async function resolvePhase(
  repoPath: string,
  phaseId: string,
  decision: HumanDecision,
  deps: Pick<PhaseRunnerDeps, "store" | "audit" | "now">,
  answer?: string,
): Promise<PhaseRunResult> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const state = (await change(deps.store, repoPath, (current) => {
    if (!current) throw new Error("No phases have run in this project yet.");
    return resolveDecision(current, phaseId, decision, at, answer);
  }))!;
  const text = answer?.trim();
  await deps.audit.record({ taskId: auditId(state, phaseId), step: "phase:resolved", outcome: "info", detail: text ? { decision, answer: text } : { decision } });
  return { status: runStatus(state), state };
}

/**
 * Asks the factory again for advice on a phase waiting for the owner, with what they have written so far (`draft`), and
 * stores it in place of the old advice. A failed call is stored as `adviceError`; it never changes the phase's status.
 */
export async function advisePhase(
  repoPath: string,
  phaseId: string,
  deps: Pick<PhaseRunnerDeps, "store" | "audit" | "now"> & { advisor: PhaseAdvisor; plans: PlanStore },
  draft?: string,
): Promise<PhaseRunState> {
  const state = await deps.store.load(repoPath);
  if (!state) throw new Error("No phases have run in this project yet.");
  const phase = state.phases.find((p) => p.id === phaseId);
  if (!phase) throw new Error(`The plan has no phase "${phaseId}".`);
  if (phase.status !== "waiting-human") throw new Error(`Phase "${phaseId}" is ${phase.status}, not waiting-human.`);
  const record = await deps.plans.load(state.planId);
  if (!record) throw new Error(`Plan "${state.planId}" not found.`);
  const advised = await advise(state, record, phaseId, { ...deps, repoPath }, draft?.trim() || undefined);
  if (advised.dropped) throw new Error(`Phase "${phaseId}" changed while the advice was prepared; ask for it again.`);
  return advised.state;
}

/** One advice call for a waiting phase, saved with the phase and audited with its cost; failures become `adviceError`. */
async function advise(
  state: PhaseRunState,
  record: PlanRecord,
  phaseId: string,
  deps: Pick<PhaseRunnerDeps, "store" | "audit" | "now" | "repoPath"> & { advisor: PhaseAdvisor },
  draft?: string,
): Promise<{ state: PhaseRunState; dropped: boolean }> {
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const phase = state.phases.find((p) => p.id === phaseId)!;
  const spec = findVersion(record, state.planVersion)?.plan.phases.find((p) => p.id === phaseId);
  const input = {
    idea: record.idea,
    phase: { id: phase.id, title: phase.title, goal: spec?.goal ?? "", tasks: spec?.tasks ?? [] },
    reasons: phase.reasons ?? (phase.reason ? [phase.reason] : []),
    ...(draft ? { draft } : {}),
  };
  let patch: Partial<PhaseState>;
  let event: Omit<AuditEvent, "taskId" | "step">;
  try {
    const result = await deps.advisor.advise(input);
    const problem = adviceProblem(result.output.decisions);
    if (problem) throw new AgentFailure(`the advice broke its rules: ${problem}`, result.costUsd);
    patch = { advice: { decisions: result.output.decisions, costUsd: result.costUsd, model: result.model, at }, adviceError: undefined };
    event = { outcome: "ok", model: result.model, costUsd: result.costUsd, detail: { decisions: result.output.decisions.length } };
  } catch (error) {
    // A failed re-ask keeps the advice the owner already had; only the error is new.
    patch = { adviceError: errorText(error) };
    event = { outcome: "error", costUsd: error instanceof AgentFailure ? error.costUsd : 0, detail: { error: errorText(error) } };
  }
  // The audit is best effort: once the advice is saved, a failing log must not report the call as failed.
  const log = (e: Omit<AuditEvent, "taskId" | "step">) => deps.audit.record({ taskId: auditId(state, phaseId), step: "phase:advice", ...e }).catch(() => undefined);
  // The call takes a while and the owner may decide meanwhile: the advice applies only to the phase as it was asked
  // about, checked and saved in one locked update so a decision cannot land in between.
  let dropped = false;
  const after = await change(deps.store, deps.repoPath, (current) => {
    const now = current?.phases.find((p) => p.id === phaseId);
    if (!current || now?.status !== "waiting-human" || now.updatedAt !== phase.updatedAt) {
      dropped = true;
      return undefined;
    }
    return updatePhase(current, phaseId, patch, at);
  });
  await log(dropped ? { outcome: "info", costUsd: event.costUsd, detail: { dropped: "the phase changed while the advice was prepared" } } : event);
  return { state: after ?? state, dropped };
}

/** A read-modify-write of the phase state: locked when the store offers `update`, load then save otherwise. */
async function change(
  store: PhaseStateStore,
  repoPath: string,
  fn: (state: PhaseRunState | undefined) => PhaseRunState | undefined,
): Promise<PhaseRunState | undefined> {
  if (store.update) return store.update(repoPath, fn);
  const current = await store.load(repoPath);
  const next = fn(current);
  if (next) await store.save(repoPath, next);
  return next ?? current;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
