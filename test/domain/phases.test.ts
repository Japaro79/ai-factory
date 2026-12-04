import { describe, expect, it } from "vitest";
import { initialState, mergeDecision, nextPhase, resolveDecision, runStatus } from "../../src/domain/phases.ts";
import type { PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type Finding, type ReviewVerdict, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "./planFixture.ts";

const NOW = "2030-01-01T00:00:00.000Z";

const record = (over: Partial<PlanRecord> = {}): PlanRecord => ({
  id: "20300101-000000-shop",
  idea: "a shop",
  platform: "pc",
  status: "approved",
  approvedVersion: 1,
  versions: [
    {
      version: 1,
      plan: plan({ phases: [{ id: "p1", title: "One", goal: "g", tasks: ["a"] }, { id: "p2", title: "Two", goal: "g", tasks: [] }, { id: "p3", title: "Three", goal: "g", tasks: [] }] }),
      request: "a shop",
      createdAt: NOW,
    },
  ],
  ...over,
});

const verdicts = (findings: Finding[] = []): ReviewVerdict[] => REVIEW_LENSES.map((lens, i) => ({ lens, summary: "ok", findings: i === 0 ? findings : [] }));
const finding = (severity: Finding["severity"]): Finding => ({ severity, file: "src/a.ts", message: "x" });
const opened = (over: Partial<Extract<TaskOutcome, { status: "pr-opened" }>> = {}): TaskOutcome => ({
  status: "pr-opened",
  prUrl: "https://github.com/acme/shop/pull/1",
  headSha: "abc1234",
  approved: true,
  risk: { level: "low", reasons: [] },
  rounds: 1,
  costUsd: 2,
  checksPassed: true,
  verdicts: verdicts(),
  missingLenses: [],
  ...over,
});
const reasonOf = (d: ReturnType<typeof mergeDecision>) => (d.merge ? "" : d.reason);

describe("mergeDecision (the strict policy, decided by code)", () => {
  it("merges only low risk, passing checks, four verdicts and no blocker or major", () => {
    expect(mergeDecision(opened())).toEqual({ merge: true });
  });

  it("still merges when the only findings are minor", () => {
    expect(mergeDecision(opened({ verdicts: verdicts([finding("minor")]) }))).toEqual({ merge: true });
  });

  it("stops on high risk and names it", () => {
    const d = mergeDecision(opened({ risk: { level: "high", reasons: ["touches auth"] } }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toMatch(/high risk.*touches auth/);
  });

  it("stops when a lens returned no verdict", () => {
    const d = mergeDecision(opened({ missingLenses: ["ux"], verdicts: verdicts().filter((v) => v.lens !== "ux") }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toMatch(/ux/);
  });

  it("stops when verdicts are fewer than four even if missingLenses is empty", () => {
    const d = mergeDecision(opened({ verdicts: verdicts().slice(0, 3) }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toMatch(/code/);
  });

  it.each(["blocker", "major"] as const)("stops on a %s finding", (severity) => {
    const d = mergeDecision(opened({ verdicts: verdicts([finding(severity)]) }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toContain(severity);
  });

  it("stops when the checks failed", () => {
    const d = mergeDecision(opened({ checksPassed: false }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toMatch(/checks/);
  });

  it("stops when the reviewers did not approve (round limit reached)", () => {
    const d = mergeDecision(opened({ approved: false }));
    expect(d.merge).toBe(false);
    expect(reasonOf(d)).toMatch(/not approved/);
  });

  it("stops on a failed outcome, such as the cost limit", () => {
    const d = mergeDecision({ status: "failed", reason: "cost budget exceeded: $16.00 > $15.00", costUsd: 16 });
    expect(d).toEqual({ merge: false, reason: "the run failed: cost budget exceeded: $16.00 > $15.00", reasons: ["the run failed: cost budget exceeded: $16.00 > $15.00"] });
  });
});

describe("phase state", () => {
  it("starts every phase of the approved version as pending", () => {
    const s = initialState(record(), 1, NOW);
    expect(s).toMatchObject({ planId: "20300101-000000-shop", planVersion: 1 });
    expect(s.phases.map((p) => [p.id, p.title, p.status, p.updatedAt])).toEqual([
      ["p1", "One", "pending", NOW],
      ["p2", "Two", "pending", NOW],
      ["p3", "Three", "pending", NOW],
    ]);
  });

  it("nextPhase is the first pending one and never goes past a waiting-human phase", () => {
    const s = initialState(record(), 1, NOW);
    expect(nextPhase(s)?.id).toBe("p1");
    const merged = { ...s, phases: s.phases.map((p, i) => (i === 0 ? { ...p, status: "merged" as const } : p)) };
    expect(nextPhase(merged)?.id).toBe("p2");
    const waiting = { ...s, phases: s.phases.map((p, i) => (i === 0 ? { ...p, status: "waiting-human" as const } : p)) };
    expect(nextPhase(waiting)).toBeUndefined();
    const done = { ...s, phases: s.phases.map((p, i) => ({ ...p, status: i === 0 ? ("skipped" as const) : ("merged" as const) })) };
    expect(nextPhase(done)).toBeUndefined();
    expect(runStatus(done)).toBe("done");
    expect(runStatus(waiting)).toBe("waiting-human");
    expect(runStatus(s)).toBe("pending");
  });

  it("resolves only a waiting-human phase: merged, retry (pending) or skip", () => {
    const s = initialState(record(), 1, NOW);
    const waiting = { ...s, phases: s.phases.map((p, i) => (i === 0 ? { ...p, status: "waiting-human" as const, reason: "high risk" } : p)) };
    const later = "2030-01-02T00:00:00.000Z";
    expect(resolveDecision(waiting, "p1", "merged", later).phases[0]).toMatchObject({ status: "merged", updatedAt: later });
    expect(resolveDecision(waiting, "p1", "retry", later).phases[0]).toMatchObject({ status: "pending" });
    expect(resolveDecision(waiting, "p1", "skip", later).phases[0]).toMatchObject({ status: "skipped" });
    expect(() => resolveDecision(waiting, "p2", "merged", later)).toThrow('Phase "p2" is pending, not waiting-human.');
    expect(() => resolveDecision(waiting, "zz", "merged", later)).toThrow('The plan has no phase "zz".');
  });
});
