import { describe, expect, it } from "vitest";
import { resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, Merger, PhaseStateStore, PhaseTaskRunner } from "../../src/application/ports.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const approved = approve({
  id: "p-shop",
  idea: "a shop",
  platform: "pc",
  status: "draft",
  versions: [
    {
      version: 1,
      plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: [] }, { id: "p2", title: "Two", goal: "g2", tasks: [] }] }),
      request: "a shop",
      createdAt: NOW.toISOString(),
    },
  ],
} satisfies PlanRecord);

const highRisk: TaskOutcome = {
  status: "pr-opened",
  prUrl: "https://github.com/acme/shop/pull/1",
  headSha: "abc1234",
  approved: true,
  risk: { level: "high", reasons: ["touches auth"] },
  rounds: 1,
  costUsd: 1,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
};

class RecordingMerger implements Merger {
  merged: Array<{ prUrl: string; headSha: string }> = [];
  constructor(private readonly failWith?: string) {}
  async merge(prUrl: string, headSha: string) {
    if (this.failWith) throw new Error(this.failWith);
    this.merged.push({ prUrl, headSha });
  }
}
class MemStore implements PhaseStateStore {
  state?: PhaseRunState;
  async load() {
    return this.state;
  }
  async save(_repo: string, s: PhaseRunState) {
    this.state = structuredClone(s);
  }
}

/** Runs p1 to a stop for the owner (high risk), with a merger that merges nothing during the run. */
async function waitingP1(merger = new RecordingMerger()) {
  const tasks: PhaseTaskRunner = { run: async () => highRisk };
  const store = new MemStore();
  const events: AuditEvent[] = [];
  const deps = { tasks, merger, store, audit: { record: async (e: AuditEvent) => void events.push(e) }, repoPath: "/repo/shop", now: () => NOW };
  await runPhases({ record: approved }, deps);
  return { deps, store, merger, events };
}

describe("the merge decision on a waiting phase", () => {
  it("a phase that stops with a pull request stores the commit the checks and reviewers saw", async () => {
    const t = await waitingP1();
    expect(t.store.state!.phases[0]).toMatchObject({ status: "waiting-human", prUrl: highRisk.prUrl, headSha: "abc1234" });
    expect(t.merger.merged).toEqual([]);
  });

  it("merges the pull request at that reviewed commit, marks the phase merged and lets the run go on", async () => {
    const t = await waitingP1();
    const r = await resolvePhase("/repo/shop", "p1", "merge", t.deps);
    expect(t.merger.merged).toEqual([{ prUrl: highRisk.prUrl, headSha: "abc1234" }]);
    expect(r.status).toBe("pending");
    expect(r.state.phases.map((p) => p.status)).toEqual(["merged", "pending"]);
    expect(t.store.state!.phases[0]).toMatchObject({ status: "merged", prUrl: highRisk.prUrl });
    expect(t.store.state!.phases[0]!.reasons).toBeUndefined();
    expect(t.events.at(-1)).toMatchObject({ taskId: "phase-p-shop-p1", step: "phase:resolved", outcome: "info", detail: { decision: "merge" } });
  });

  it("a failed merge leaves the phase waiting and returns the error", async () => {
    const t = await waitingP1();
    t.deps.merger = new RecordingMerger("head moved");
    const before = JSON.stringify(t.store.state);
    await expect(resolvePhase("/repo/shop", "p1", "merge", t.deps)).rejects.toThrow("head moved");
    expect(JSON.stringify(t.store.state)).toBe(before);
  });

  it("refuses a phase saved without its reviewed commit, and says how to merge it by hand", async () => {
    const t = await waitingP1();
    delete t.store.state!.phases[0]!.headSha;
    const before = JSON.stringify(t.store.state);
    await expect(resolvePhase("/repo/shop", "p1", "merge", t.deps)).rejects.toThrow(
      'Phase "p1" has no reviewed commit to merge; merge its pull request on GitHub and choose merged.',
    );
    expect(t.merger.merged).toEqual([]);
    expect(JSON.stringify(t.store.state)).toBe(before);
  });

  it("refuses an answer with merge, as with merged and skip", async () => {
    const t = await waitingP1();
    await expect(resolvePhase("/repo/shop", "p1", "merge", t.deps, "go")).rejects.toThrow("An answer goes only with retry, not with merge.");
    expect(t.merger.merged).toEqual([]);
  });
});
