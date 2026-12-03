import { describe, expect, it } from "vitest";
import { GhMerger } from "../../src/adapters/ghMerger.ts";
import { resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, PhaseStateStore } from "../../src/application/ports.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

type Opened = Extract<TaskOutcome, { status: "pr-opened" }>;
const base = (): Opened => ({ status: "pr-opened", prUrl: "https://github.com/a/b/pull/1", headSha: "abc1234", approved: true, risk: { level: "low", reasons: [] }, rounds: 1, costUsd: 1, checksPassed: true, verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })), missingLenses: [] });
const NOW = new Date("2030-01-01T00:00:00.000Z");
const rec: PlanRecord = approve({ id: "p", idea: "i", platform: "pc", status: "draft", versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g", tasks: [] }, { id: "p2", title: "Two", goal: "g", tasks: [] }] }), request: "i", createdAt: NOW.toISOString() }] });
class Mem implements PhaseStateStore { state?: PhaseRunState; async load() { return this.state && structuredClone(this.state); } async save(_r: string, s: PhaseRunState) { this.state = structuredClone(s); } }
const mk = (outcomes: TaskOutcome[], mergeFail = false) => {
  const ran: string[] = []; const merged: string[] = []; const shas: string[] = []; const store = new Mem(); const events: AuditEvent[] = [];
  const deps = { tasks: { run: async (p: { id: string }) => { ran.push(p.id); return outcomes[ran.length - 1] as TaskOutcome; } }, merger: { merge: async (u: string, sha: string) => { if (mergeFail) throw new Error("boom"); merged.push(u); shas.push(sha); } }, store, audit: { record: async (e: AuditEvent) => void events.push(e) }, repoPath: "/r", now: () => NOW };
  return { ran, merged, shas, store, deps };
};
describe("phase runner probes", () => {
  it("merges each phase at the head commit its reviewers approved", async () => {
    const t = mk([base(), { ...base(), headSha: "def5678" }]);
    await runPhases({ record: rec }, t.deps);
    expect(t.shas).toEqual(["abc1234", "def5678"]);
  });
  it("merge throwing -> waiting-human with prUrl, nothing after", async () => {
    const t = mk([base(), base()], true);
    const r = await runPhases({ record: rec }, t.deps);
    expect(r.status).toBe("waiting-human");
    expect(t.store.state?.phases.map((p) => p.status)).toEqual(["waiting-human", "pending"]);
    expect(t.store.state?.phases[0]).toMatchObject({ prUrl: "https://github.com/a/b/pull/1", reason: "the merge failed: boom" });
    expect(t.ran).toEqual(["p1"]);
  });
  it("crash-left running is not re-run", async () => {
    const t = mk([base(), base()]);
    t.store.state = { planId: "p", planVersion: 1, phases: [{ id: "p1", title: "One", status: "running", updatedAt: "" }, { id: "p2", title: "Two", status: "pending", updatedAt: "" }] };
    const r = await runPhases({ record: rec }, t.deps);
    expect(r.status).toBe("waiting-human");
    expect(t.ran).toEqual([]);
    expect(t.merged).toEqual([]);
  });
  it("resolve rejects non-waiting phases and leaves state unchanged", async () => {
    const t = mk([]);
    t.store.state = { planId: "p", planVersion: 1, phases: [{ id: "p1", title: "One", status: "merged", updatedAt: "" }, { id: "p2", title: "Two", status: "pending", updatedAt: "" }] };
    const before = JSON.stringify(t.store.state);
    for (const d of ["merged", "retry", "skip"] as const) {
      await expect(resolvePhase("/r", "p2", d, t.deps)).rejects.toThrow("is pending, not waiting-human.");
      await expect(resolvePhase("/r", "p1", d, t.deps)).rejects.toThrow(/not waiting-human/);
    }
    expect(JSON.stringify(t.store.state)).toBe(before);
  });
  it("retry after waiting reruns only that phase", async () => {
    const t = mk([{ ...base(), risk: { level: "high", reasons: ["x"] } }, base(), base()]);
    await runPhases({ record: rec }, t.deps);
    await resolvePhase("/r", "p1", "retry", t.deps);
    const r = await runPhases({ record: rec }, t.deps);
    expect(r.status).toBe("done");
    expect(t.ran).toEqual(["p1", "p1", "p2"]);
  });
});
describe("GhMerger argv", () => {
  it("merges at the reviewed commit with match-head-commit, never reads the current head, no force or admin", async () => {
    const calls: string[][] = [];
    const m = new GhMerger(async (_c: string, args: string[]) => { calls.push(args); return { code: 0, stdout: "", stderr: "" } as never; });
    await m.merge("https://github.com/a/b/pull/9", "abcdef1");
    expect(calls).toEqual([["pr", "merge", "https://github.com/a/b/pull/9", "--merge", "--match-head-commit", "abcdef1"]]);
  });
  it("a bad sha never reaches gh", async () => {
    const calls: string[][] = [];
    const m = new GhMerger(async (_c: string, args: string[]) => { calls.push(args); return { code: 0, stdout: "", stderr: "" } as never; });
    await expect(m.merge("u", "--admin")).rejects.toThrow("not a commit sha, refusing to merge u");
    expect(calls).toEqual([]);
  });
});
