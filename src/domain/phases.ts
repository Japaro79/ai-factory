import { findVersion, type PlanRecord } from "./plan.ts";
import { REVIEW_LENSES, type RiskLevel, type TaskOutcome } from "./types.ts";

/* The phases of an approved plan, built one after another. Pure: the runner, the store and the merger are ports. */

export type PhaseStatus = "pending" | "running" | "merged" | "waiting-human" | "skipped";

export interface PhaseState {
  id: string;
  title: string;
  status: PhaseStatus;
  prUrl?: string;
  /** Why a human is needed (waiting-human only). */
  reason?: string;
  risk?: RiskLevel;
  rounds?: number;
  costUsd?: number;
  updatedAt: string;
}

export interface PhaseRunState {
  planId: string;
  planVersion: number;
  phases: PhaseState[];
}

/** "pending" means the run can go on; it is the state after a retry. */
export type PhaseRunStatus = "done" | "waiting-human" | "pending";
export type HumanDecision = "merged" | "retry" | "skip";
export const HUMAN_DECISIONS: readonly HumanDecision[] = ["merged", "retry", "skip"];

export type MergeDecision = { merge: true } | { merge: false; reason: string };

/**
 * THE merge policy, decided by code and never by an agent. A phase is merged only when the task ended in a pull
 * request, the risk is low, the checks passed, all four reviewers returned a verdict and none of them left a blocker
 * or a major finding. Anything else stops the run for a human, with the causes named.
 */
export function mergeDecision(outcome: TaskOutcome): MergeDecision {
  if (outcome.status === "failed") return { merge: false, reason: `the run failed: ${outcome.reason}` };
  const causes: string[] = [];
  if (outcome.risk.level !== "low") causes.push(`high risk (${outcome.risk.reasons.join("; ") || "no reason given"})`);
  if (!outcome.checksPassed) causes.push("the checks did not pass");
  for (const lens of REVIEW_LENSES) {
    if (!outcome.verdicts.some((v) => v.lens === lens) || outcome.missingLenses.includes(lens)) causes.push(`no verdict from the ${lens} reviewer`);
  }
  for (const verdict of outcome.verdicts) {
    for (const f of verdict.findings) {
      if (f.severity === "minor") continue;
      causes.push(`${f.severity} finding from ${verdict.lens}${f.file ? ` in ${f.file}` : ""}: ${f.message}`);
    }
  }
  if (!outcome.approved) causes.push("not approved by the reviewers");
  return causes.length === 0 ? { merge: true } : { merge: false, reason: causes.join("; ") };
}

/** Every phase of the approved version, pending. */
export function initialState(record: PlanRecord, version: number, now: string): PhaseRunState {
  const v = findVersion(record, version);
  if (!v) throw new Error(`Plan ${record.id} has no version ${version}.`);
  return { planId: record.id, planVersion: version, phases: v.plan.phases.map((p) => ({ id: p.id, title: p.title, status: "pending" as const, updatedAt: now })) };
}

/** The first pending phase; never past one that is running or waiting for a human. */
export function nextPhase(state: PhaseRunState): PhaseState | undefined {
  for (const phase of state.phases) {
    if (phase.status === "pending") return phase;
    if (phase.status === "running" || phase.status === "waiting-human") return undefined;
  }
  return undefined;
}

export function runStatus(state: PhaseRunState): PhaseRunStatus {
  if (state.phases.some((p) => p.status === "waiting-human")) return "waiting-human";
  return state.phases.every((p) => p.status === "merged" || p.status === "skipped") ? "done" : "pending";
}

/** A new state with `patch` applied to one phase. */
export function updatePhase(state: PhaseRunState, id: string, patch: Partial<Omit<PhaseState, "id" | "title">>, now: string): PhaseRunState {
  if (!state.phases.some((p) => p.id === id)) throw new Error(`The plan has no phase "${id}".`);
  return { ...state, phases: state.phases.map((p) => (p.id === id ? { ...p, ...patch, updatedAt: now } : p)) };
}

/** The human's answer for a phase that is waiting: it was merged by hand, run it again, or skip it. */
export function resolveDecision(state: PhaseRunState, id: string, decision: HumanDecision, now: string): PhaseRunState {
  const phase = state.phases.find((p) => p.id === id);
  if (!phase) throw new Error(`The plan has no phase "${id}".`);
  if (phase.status !== "waiting-human") throw new Error(`Phase "${id}" is ${phase.status}, not waiting-human.`);
  const status = decision === "merged" ? "merged" : decision === "retry" ? "pending" : "skipped";
  return updatePhase(state, id, status === "pending" ? { status, reason: undefined, prUrl: undefined } : { status, reason: undefined }, now);
}
