import { findVersion, type PlanRecord } from "./plan.ts";
import { REVIEW_LENSES, type RiskLevel, type TaskOutcome } from "./types.ts";

/* The phases of an approved plan, built one after another. Pure: the runner, the store and the merger are ports. */

export type PhaseStatus = "pending" | "running" | "merged" | "waiting-human" | "skipped";

export interface PhaseState {
  id: string;
  title: string;
  status: PhaseStatus;
  prUrl?: string;
  /** The commit of `prUrl` the checks and reviewers saw; the owner's merge decision lands exactly this commit. */
  headSha?: string;
  /** The pull request of the attempt a retry replaced; the next run that opens a new one closes it, then clears this. */
  supersededPrUrl?: string;
  /** Why a human is needed (waiting-human only). */
  reason?: string;
  /** The same causes, one per item, for the owner to read and answer (waiting-human only). */
  reasons?: string[];
  /** The owner's answer given with the last retry; the next run of the phase follows it. */
  answer?: PhaseAnswer;
  /** The factory's advice on the causes (waiting-human only); absent when it was not asked for or the call failed. */
  advice?: PhaseAdvice;
  /** Why the advice call failed; the owner then decides from the plain causes. */
  adviceError?: string;
  risk?: RiskLevel;
  rounds?: number;
  costUsd?: number;
  updatedAt: string;
}

/** What the owner answered to the causes that stopped a phase, and those causes. */
export interface PhaseAnswer {
  text: string;
  reasons: string[];
  at: string;
}

/** One way to settle a decision: what it is, its tradeoffs, and one line on why it fits or not. */
export interface AdviceOption {
  label: string;
  tradeoffs: string;
  why: string;
}

/** A decision the owner must make, with 2 to 4 options and the index of the recommended one. */
export interface AdviceDecision {
  question: string;
  options: AdviceOption[];
  recommended: number;
}

/** The factory's advice on why a phase stopped, with what the advice call cost. */
export interface PhaseAdvice {
  decisions: AdviceDecision[];
  costUsd: number;
  model: string;
  at: string;
}

/** What breaks the advice rules (at least one decision, 2 to 4 options each, a recommendation among them), or undefined. */
export function adviceProblem(decisions: AdviceDecision[]): string | undefined {
  if (decisions.length === 0) return "the advice has no decision";
  for (const d of decisions) {
    if (d.options.length < 2 || d.options.length > 4) return `"${d.question}" needs 2 to 4 options, not ${d.options.length}`;
    if (!Number.isInteger(d.recommended) || d.recommended < 0 || d.recommended >= d.options.length) return `"${d.question}" does not recommend one of its options`;
  }
  return undefined;
}

export interface PhaseRunState {
  planId: string;
  planVersion: number;
  phases: PhaseState[];
}

/** "pending" means the run can go on; it is the state after a retry. */
export type PhaseRunStatus = "done" | "waiting-human" | "pending";
/** `merge`: the factory merges the phase's pull request; `merged`: the owner already merged it by hand. */
export type HumanDecision = "merge" | "merged" | "retry" | "skip";
export const HUMAN_DECISIONS: readonly HumanDecision[] = ["merge", "merged", "retry", "skip"];

/** `reason` joins the causes in one line; `reasons` keeps each one apart, every risk reason included. */
export type MergeDecision = { merge: true } | { merge: false; reason: string; reasons: string[] };

/**
 * THE merge policy, decided by code and never by an agent. A phase is merged only when the task ended in a pull
 * request, the risk is low, the checks passed, all four reviewers returned a verdict and none of them left a blocker
 * or a major finding. Anything else stops the run for a human, with the causes named.
 */
export function mergeDecision(outcome: TaskOutcome): MergeDecision {
  if (outcome.status === "failed") {
    const reason = `the run failed: ${outcome.reason}`;
    return { merge: false, reason, reasons: [reason] };
  }
  const causes: string[] = [];
  const items: string[] = [];
  if (outcome.risk.level !== "low") {
    const risks = outcome.risk.reasons.length ? outcome.risk.reasons : ["no reason given"];
    causes.push(`high risk (${risks.join("; ")})`);
    items.push(...risks.map((r) => `high risk: ${r}`));
  }
  const others = causes.length;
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
  return causes.length === 0 ? { merge: true } : { merge: false, reason: causes.join("; "), reasons: [...items, ...causes.slice(others)] };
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

/**
 * The human's answer for a phase that is waiting: merge it (the caller merges the pull request first), it was merged by
 * hand, run it again, or skip it. A retry may carry the
 * owner's answer to the causes; it is kept with those causes for the next run. A blank answer counts as none, and a retry
 * without one keeps an earlier answer.
 */
export function resolveDecision(state: PhaseRunState, id: string, decision: HumanDecision, now: string, answer?: string): PhaseRunState {
  const phase = state.phases.find((p) => p.id === id);
  if (!phase) throw new Error(`The plan has no phase "${id}".`);
  if (phase.status !== "waiting-human") throw new Error(`Phase "${id}" is ${phase.status}, not waiting-human.`);
  const text = answer?.trim();
  if (text && decision !== "retry") throw new Error(`An answer goes only with retry, not with ${decision}.`);
  const cleared = { reason: undefined, reasons: undefined, advice: undefined, adviceError: undefined };
  if (decision !== "retry") return updatePhase(state, id, { ...cleared, supersededPrUrl: undefined, status: decision === "skip" ? "skipped" : "merged" }, now);
  const asked = phase.reasons ?? (phase.reason ? [phase.reason] : []);
  // The PR of this attempt (or of an earlier one a failed retry never replaced) is remembered for the next run to close.
  return updatePhase(state, id, { ...cleared, status: "pending", prUrl: undefined, headSha: undefined, supersededPrUrl: phase.prUrl ?? phase.supersededPrUrl, ...(text ? { answer: { text, reasons: asked, at: now } } : {}) }, now);
}
