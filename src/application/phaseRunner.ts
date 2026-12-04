import {
  initialState,
  mergeDecision,
  nextPhase,
  resolveDecision,
  runStatus,
  updatePhase,
  type HumanDecision,
  type PhaseRunState,
  type PhaseRunStatus,
} from "../domain/phases.ts";
import { findVersion, type PlanRecord } from "../domain/plan.ts";
import type { TaskOutcome } from "../domain/types.ts";
import type { AuditLog, Merger, PhaseStateStore, PhaseTaskRunner } from "./ports.ts";

export interface PhaseRunnerDeps {
  tasks: PhaseTaskRunner;
  merger: Merger;
  store: PhaseStateStore;
  audit: AuditLog;
  repoPath: string;
  now?: () => Date;
}

export interface PhaseRunResult {
  status: PhaseRunStatus;
  state: PhaseRunState;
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
    state = updatePhase(state, phase.id, { status: "running", reason: undefined, reasons: undefined }, now());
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
    if (reason !== undefined) break;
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
  const current = await deps.store.load(repoPath);
  if (!current) throw new Error("No phases have run in this project yet.");
  const at = (deps.now ?? (() => new Date()))().toISOString();
  const state = resolveDecision(current, phaseId, decision, at, answer);
  await deps.store.save(repoPath, state);
  const text = answer?.trim();
  await deps.audit.record({ taskId: auditId(state, phaseId), step: "phase:resolved", outcome: "info", detail: text ? { decision, answer: text } : { decision } });
  return { status: runStatus(state), state };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
