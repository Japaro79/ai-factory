import { describe, expect, it } from "vitest";
import { mergeDecision, resolveDecision, type PhaseRunState } from "../../src/domain/phases.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";

const NOW = "2030-01-01T00:00:00.000Z";
const LATER = "2030-01-02T00:00:00.000Z";

const waiting = (over: Partial<PhaseRunState["phases"][number]> = {}): PhaseRunState => ({
  planId: "p-shop",
  planVersion: 1,
  phases: [
    {
      id: "p1",
      title: "One",
      status: "waiting-human",
      prUrl: "https://github.com/acme/shop/pull/1",
      reason: "high risk (touches auth; escalated: sends text to an external service)",
      reasons: ["high risk: touches auth", "high risk: escalated: sends text to an external service"],
      updatedAt: NOW,
      ...over,
    },
  ],
});

describe("mergeDecision keeps each cause apart", () => {
  it("lists every risk reason and every other cause on its own, and keeps the joined reason as before", () => {
    const outcome: TaskOutcome = {
      status: "pr-opened",
      prUrl: "https://github.com/acme/shop/pull/1",
      headSha: "abc1234",
      approved: true,
      risk: { level: "high", reasons: ["touches auth", "escalated: sends text to an external service"] },
      rounds: 1,
      costUsd: 1,
      checksPassed: false,
      verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
      missingLenses: [],
    };
    const decision = mergeDecision(outcome);
    expect(decision).toEqual({
      merge: false,
      reason: "high risk (touches auth; escalated: sends text to an external service); the checks did not pass",
      reasons: ["high risk: touches auth", "high risk: escalated: sends text to an external service", "the checks did not pass"],
    });
  });

  it("gives a failed run one cause", () => {
    expect(mergeDecision({ status: "failed", reason: "boom", costUsd: 0 })).toEqual({ merge: false, reason: "the run failed: boom", reasons: ["the run failed: boom"] });
  });
});

describe("resolveDecision with the owner's answer", () => {
  it("retry stores the answer with the causes it answers and clears the causes and the PR", () => {
    const phase = resolveDecision(waiting(), "p1", "retry", LATER, "  Do not use that service; use the official API with my key.  ").phases[0]!;
    expect(phase).toEqual({
      id: "p1",
      title: "One",
      status: "pending",
      supersededPrUrl: "https://github.com/acme/shop/pull/1",
      updatedAt: LATER,
      answer: { text: "Do not use that service; use the official API with my key.", reasons: ["high risk: touches auth", "high risk: escalated: sends text to an external service"], at: LATER },
    });
  });

  it("answers a phase saved before causes were kept apart with its single reason", () => {
    const phase = resolveDecision(waiting({ reasons: undefined }), "p1", "retry", LATER, "go on").phases[0]!;
    expect(phase.answer?.reasons).toEqual(["high risk (touches auth; escalated: sends text to an external service)"]);
  });

  it("retry without an answer keeps an earlier answer, and a blank answer counts as none", () => {
    const earlier = { text: "use the official API", reasons: ["x"], at: NOW };
    expect(resolveDecision(waiting({ answer: earlier }), "p1", "retry", LATER).phases[0]!.answer).toEqual(earlier);
    expect(resolveDecision(waiting({ answer: earlier }), "p1", "retry", LATER, "   ").phases[0]!.answer).toEqual(earlier);
  });

  it("refuses an answer with merged or skip, and clears the causes on those decisions", () => {
    for (const decision of ["merged", "skip"] as const) {
      expect(() => resolveDecision(waiting(), "p1", decision, LATER, "an answer")).toThrow(`An answer goes only with retry, not with ${decision}.`);
      const phase = resolveDecision(waiting(), "p1", decision, LATER).phases[0]!;
      expect([phase.reason, phase.reasons]).toEqual([undefined, undefined]);
    }
  });
});
