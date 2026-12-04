import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPhaseStateStore } from "../../src/adapters/phaseStateStore.ts";
import { runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, PhaseStateStore } from "../../src/application/ports.ts";
import { updatePhase, type PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const record: PlanRecord = approve({
  id: "p-lock",
  idea: "an app",
  platform: "pc",
  status: "draft",
  versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: ["a"] }, { id: "p2", title: "Two", goal: "g2", tasks: [] }] }), request: "x", createdAt: NOW.toISOString() }],
});
const opened: TaskOutcome = {
  status: "pr-opened",
  prUrl: "https://github.com/acme/tr/pull/1",
  headSha: "abc1234",
  approved: true,
  risk: { level: "low", reasons: [] },
  rounds: 1,
  costUsd: 2,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
};

let repo: string;
beforeEach(async () => void (repo = await mkdtemp(join(tmpdir(), "factory-run-lock-"))));
afterEach(async () => rm(repo, { recursive: true, force: true }));

/** A run whose first task, while it builds, lets `meanwhile` change the stored state the way the panel would. */
const setup = (meanwhile: (store: JsonPhaseStateStore) => Promise<unknown>) => {
  const store = new JsonPhaseStateStore();
  const events: AuditEvent[] = [];
  const built: string[] = [];
  const deps = {
    tasks: {
      run: async (phase: { id: string }) => {
        built.push(phase.id);
        if (built.length === 1) await meanwhile(store);
        return opened;
      },
    },
    merger: { merge: async () => undefined },
    store,
    audit: { record: async (e: AuditEvent) => void events.push(e) },
    repoPath: repo,
    now: () => NOW,
  };
  return { store, events, built, deps };
};

describe("runPhases saves under the lock", () => {
  it("keeps a change another process saved while a phase was building", async () => {
    const t = setup((store) => store.update(repo, (s) => updatePhase(s!, "p2", { status: "skipped" }, "2030-01-02T00:00:00.000Z")));
    const result = await runPhases({ record }, t.deps);
    expect(t.built).toEqual(["p1"]);
    expect(result.status).toBe("done");
    expect((await t.store.load(repo))!.phases.map((p) => [p.id, p.status])).toEqual([["p1", "merged"], ["p2", "skipped"]]);
  });

  it("does not overwrite a phase the owner decided while it was building, and reports the run as superseded", async () => {
    const t = setup((store) => store.update(repo, (s) => updatePhase(s!, "p1", { status: "skipped" }, "2030-01-02T00:00:00.000Z")));
    const result = await runPhases({ record }, t.deps);
    expect(result.superseded).toBe("p1");
    expect(t.built).toEqual(["p1"]);
    expect((await t.store.load(repo))!.phases.map((p) => [p.id, p.status])).toEqual([["p1", "skipped"], ["p2", "pending"]]);
    expect(t.events.find((e) => e.step === "phase:dropped")).toMatchObject({ taskId: "phase-p-lock-p1", outcome: "info", costUsd: 2 });
    expect(t.events.some((e) => e.step === "phase:merged")).toBe(false);
  });

  it("does not spin when phases.json disappears between phases: it is recreated and the build goes on", async () => {
    const js = new JsonPhaseStateStore();
    const built: string[] = [];
    const deps = {
      tasks: { run: async (p: { id: string }) => { built.push(p.id); if (built.length > 5) throw new Error("runaway"); return opened; } },
      merger: { merge: async () => undefined },
      store: js,
      repoPath: repo,
      now: () => NOW,
      audit: { record: async (e: AuditEvent) => { if (e.step === "phase:merged" && built.length === 1) await rm(join(repo, ".factory", "phases.json"), { force: true }); } },
    };
    const out = await Promise.race([runPhases({ record }, deps).then(() => "ended", () => "ended"), new Promise((r) => setTimeout(() => r("hang"), 3000))]);
    expect(out).toBe("ended");
    expect(built).toEqual(["p1", "p2"]);
    expect((await js.load(repo))!.phases.map((p) => [p.id, p.status])).toEqual([["p1", "merged"], ["p2", "merged"]]);
  }, 10_000);

  it("does not spin either when a store without update loses its state between phases", async () => {
    const mem: { state?: PhaseRunState } = {};
    const store: PhaseStateStore = { load: async () => mem.state, save: async (_r, s) => void (mem.state = structuredClone(s)) };
    const built: string[] = [];
    const deps = {
      tasks: { run: async (p: { id: string }) => { built.push(p.id); if (built.length > 5) throw new Error("runaway"); return opened; } },
      merger: { merge: async () => undefined },
      store,
      repoPath: repo,
      now: () => NOW,
      audit: { record: async (e: AuditEvent) => { if (e.step === "phase:merged" && built.length === 1) mem.state = undefined; } },
    };
    const out = await Promise.race([runPhases({ record }, deps).then(() => "ended", () => "ended"), new Promise((r) => setTimeout(() => r("hang"), 3000))]);
    expect(out).toBe("ended");
    expect(built).toEqual(["p1", "p2"]);
  }, 10_000);

  it("builds every phase through the store's locked update when it has one, never with a plain save after the first", async () => {
    const mem: { state?: PhaseRunState } = {};
    let updates = 0;
    let saves = 0;
    const store: PhaseStateStore = {
      load: async () => mem.state,
      save: async (_r, s) => {
        saves++;
        mem.state = structuredClone(s);
      },
      update: async (_r, fn) => {
        updates++;
        const next = await fn(mem.state);
        if (next) mem.state = structuredClone(next);
        return mem.state;
      },
    };
    const t = setup(async () => undefined);
    const result = await runPhases({ record }, { ...t.deps, store });
    expect(result.status).toBe("done");
    expect(saves).toBe(0);
    expect(updates).toBe(1 + 2 * 2);
  });
});
