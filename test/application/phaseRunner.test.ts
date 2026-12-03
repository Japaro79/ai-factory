import { describe, expect, it } from "vitest";
import { resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, Merger, PhaseStateStore, PhaseTaskRunner } from "../../src/application/ports.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const draft: PlanRecord = {
  id: "p-shop",
  idea: "a shop",
  platform: "pc",
  status: "draft",
  versions: [
    {
      version: 1,
      plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: ["a", "b"] }, { id: "p2", title: "Two", goal: "g2", tasks: [] }, { id: "p3", title: "Three", goal: "g3", tasks: [] }] }),
      request: "a shop",
      createdAt: NOW.toISOString(),
    },
  ],
};
const approved = approve(draft);

type Opened = Extract<TaskOutcome, { status: "pr-opened" }>;
const good = (n: number): Opened => ({
  status: "pr-opened",
  prUrl: `https://github.com/acme/shop/pull/${n}`,
  headSha: "abc1234",
  approved: true,
  risk: { level: "low", reasons: [] },
  rounds: 1,
  costUsd: 1,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
});
const high = (n: number): Opened => ({ ...good(n), risk: { level: "high", reasons: ["touches auth"] } });

class FakeTasks implements PhaseTaskRunner {
  ran: Array<{ id: string; title: string; goal: string; tasks: string[] }> = [];
  constructor(private readonly outcomes: Array<TaskOutcome | Error>) {}
  async run(phase: { id: string; title: string; goal: string; tasks: string[] }) {
    this.ran.push(phase);
    const o = this.outcomes[this.ran.length - 1]!;
    if (o instanceof Error) throw o;
    return o;
  }
}
class FakeMerger implements Merger {
  merged: string[] = [];
  constructor(private readonly failWith?: string) {}
  async merge(prUrl: string) {
    if (this.failWith) throw new Error(this.failWith);
    this.merged.push(prUrl);
  }
}
class MemStore implements PhaseStateStore {
  saves: PhaseRunState[] = [];
  state?: PhaseRunState;
  async load() {
    return this.state;
  }
  async save(_repo: string, s: PhaseRunState) {
    this.state = structuredClone(s);
    this.saves.push(structuredClone(s));
  }
}
const setup = (outcomes: Array<TaskOutcome | Error>, merger = new FakeMerger()) => {
  const tasks = new FakeTasks(outcomes);
  const store = new MemStore();
  const events: AuditEvent[] = [];
  const deps = { tasks, merger, store, audit: { record: async (e: AuditEvent) => void events.push(e) }, repoPath: "/repo/shop", now: () => NOW };
  return { tasks, merger, store, events, deps };
};
const statuses = (s?: PhaseRunState) => s?.phases.map((p) => p.status);

describe("runPhases", () => {
  it("builds and merges every phase in order when each is low risk and fully approved", async () => {
    const t = setup([good(1), good(2), good(3)]);
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.status).toBe("done");
    expect(statuses(result.state)).toEqual(["merged", "merged", "merged"]);
    expect(t.tasks.ran.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
    expect(t.tasks.ran[0]).toEqual({ id: "p1", title: "One", goal: "g1", tasks: ["a", "b"] });
    expect(t.merger.merged).toEqual([1, 2, 3].map((n) => `https://github.com/acme/shop/pull/${n}`));
    expect(result.state.phases[0]).toMatchObject({ prUrl: "https://github.com/acme/shop/pull/1", risk: "low", rounds: 1, costUsd: 1 });
  });

  it("marks a phase running and saves before running it", async () => {
    const t = setup([good(1), good(2), good(3)]);
    await runPhases({ record: approved }, t.deps);
    expect(statuses(t.store.saves[0])).toEqual(["pending", "pending", "pending"]);
    expect(t.store.saves[1]!.phases[0]!.status).toBe("running");
  });

  it("stops at the first high-risk phase, persists reason and PR, and runs nothing after it", async () => {
    const t = setup([good(1), high(2), good(3)]);
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(statuses(t.store.state)).toEqual(["merged", "waiting-human", "pending"]);
    expect(t.store.state!.phases[1]).toMatchObject({ prUrl: "https://github.com/acme/shop/pull/2", risk: "high" });
    expect(t.store.state!.phases[1]!.reason).toMatch(/high risk.*touches auth/);
    expect(t.tasks.ran.map((p) => p.id)).toEqual(["p1", "p2"]);
    expect(t.merger.merged).toEqual(["https://github.com/acme/shop/pull/1"]);
    expect(t.events.some((e) => e.step === "phase:waiting-human" && e.taskId.includes("p2"))).toBe(true);
  });

  it("stops on a failed task outcome (round or cost limit) with its reason", async () => {
    const t = setup([{ status: "failed", reason: "cost budget exceeded: $16.00 > $15.00", costUsd: 16 }]);
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(result.state.phases[0]).toMatchObject({ status: "waiting-human", costUsd: 16 });
    expect(result.state.phases[0]!.reason).toContain("cost budget exceeded");
    expect(t.merger.merged).toEqual([]);
  });

  it("stops when the phase runner throws", async () => {
    const t = setup([new Error("boom")]);
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.state.phases[0]).toMatchObject({ status: "waiting-human" });
    expect(result.state.phases[0]!.reason).toContain("boom");
  });

  it("stops with the merge error when the merge throws, keeping the PR url", async () => {
    const t = setup([good(1), good(2)], new FakeMerger("checks still pending"));
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(result.state.phases[0]).toMatchObject({ status: "waiting-human", prUrl: "https://github.com/acme/shop/pull/1" });
    expect(result.state.phases[0]!.reason).toContain("checks still pending");
    expect(t.tasks.ran).toHaveLength(1);
  });

  it("refuses an unapproved plan without running or saving anything", async () => {
    const t = setup([good(1)]);
    await expect(runPhases({ record: draft }, t.deps)).rejects.toThrow("Plan p-shop is not approved; approve it before building the phases.");
    expect(t.tasks.ran).toEqual([]);
    expect(t.store.saves).toEqual([]);
  });

  it("does not run again while a phase is waiting for a human", async () => {
    const t = setup([high(1), good(2)]);
    await runPhases({ record: approved }, t.deps);
    const again = await runPhases({ record: approved }, t.deps);
    expect(again.status).toBe("waiting-human");
    expect(t.tasks.ran).toHaveLength(1);
  });

  it("turns a phase left running by a crashed run into waiting-human instead of running it twice", async () => {
    const t = setup([good(1)]);
    const at = NOW.toISOString();
    t.store.state = {
      planId: "p-shop",
      planVersion: 1,
      phases: [
        { id: "p1", title: "One", status: "running", updatedAt: at },
        { id: "p2", title: "Two", status: "pending", updatedAt: at },
        { id: "p3", title: "Three", status: "pending", updatedAt: at },
      ],
    };
    const result = await runPhases({ record: approved }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(result.state.phases[0]!.reason).toMatch(/interrupted/);
    expect(t.tasks.ran).toEqual([]);
  });
});

describe("resolvePhase", () => {
  const waitingAt = async () => {
    const t = setup([good(1), high(2), good(3), good(4)]);
    await runPhases({ record: approved }, t.deps);
    return t;
  };

  it("merged: the human merged it by hand, so the run can continue after it", async () => {
    const t = await waitingAt();
    const r = await resolvePhase("/repo/shop", "p2", "merged", t.deps);
    expect(statuses(r.state)).toEqual(["merged", "merged", "pending"]);
    const resumed = await runPhases({ record: approved }, t.deps);
    expect(resumed.status).toBe("done");
    expect(t.tasks.ran.map((p) => p.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("retry: the phase becomes pending and runs again", async () => {
    const t = await waitingAt();
    const r = await resolvePhase("/repo/shop", "p2", "retry", t.deps);
    expect(r.state.phases[1]!.status).toBe("pending");
    await runPhases({ record: approved }, t.deps);
    expect(t.tasks.ran.map((p) => p.id)).toEqual(["p1", "p2", "p2", "p3"]);
  });

  it("skip: the phase is skipped and the run continues with the next one", async () => {
    const t = await waitingAt();
    expect(statuses((await resolvePhase("/repo/shop", "p2", "skip", t.deps)).state)).toEqual(["merged", "skipped", "pending"]);
  });

  it("refuses a phase that is not waiting-human, and leaves the state untouched", async () => {
    const t = await waitingAt();
    const before = JSON.stringify(t.store.state);
    await expect(resolvePhase("/repo/shop", "p1", "skip", t.deps)).rejects.toThrow('Phase "p1" is merged, not waiting-human.');
    expect(JSON.stringify(t.store.state)).toBe(before);
  });

  it("refuses when nothing has run yet", async () => {
    const t = setup([]);
    await expect(resolvePhase("/repo/shop", "p1", "skip", t.deps)).rejects.toThrow("No phases have run in this project yet.");
  });
});
