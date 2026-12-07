import { describe, expect, it } from "vitest";
import type { BuildStatus, BuildStatusStore, Merger, PhaseStateStore, PhaseTaskRunner, PlanStore } from "../../src/application/ports.ts";
import { phasesCommand, type PhasesArgs, type PhasesCommandDeps } from "../../src/commands/phases.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const record = (status: "draft" | "approved"): PlanRecord => {
  const draft: PlanRecord = {
    id: "p-shop",
    idea: "a shop",
    platform: "pc",
    status: "draft",
    versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g", tasks: [] }, { id: "p2", title: "Two", goal: "g", tasks: [] }] }), request: "a shop", createdAt: "2030-01-01T00:00:00.000Z" }],
  };
  return status === "approved" ? approve(draft) : draft;
};
const opened = (n: number, level: "low" | "high"): TaskOutcome => ({
  status: "pr-opened",
  prUrl: `https://github.com/acme/shop/pull/${n}`,
  headSha: "abc1234",
  approved: true,
  risk: { level, reasons: level === "high" ? ["touches auth"] : [] },
  rounds: 1,
  costUsd: 1,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
});

function setup(plans: PlanRecord[], outcomes: TaskOutcome[], appPlanId?: string, build?: BuildStatusStore, advisor?: PhasesCommandDeps["advisor"]) {
  let state: PhaseRunState | undefined;
  const store: PhaseStateStore = { load: async () => state, save: async (_r, s) => void (state = structuredClone(s)) };
  const plansStore: PlanStore = { save: async () => {}, load: async (id) => plans.find((p) => p.id === id), list: async () => plans };
  let i = 0;
  const tasks: PhaseTaskRunner = { run: async () => outcomes[i++]! };
  const merged: string[] = [];
  const merger: Merger = { merge: async (url) => void merged.push(url) };
  const deps: PhasesCommandDeps = { repoPath: "/repo/shop", store, plans: plansStore, tasks, merger, audit: { record: async () => {} }, readAppPlanId: async () => appPlanId, build, ...(advisor ? { advisor } : {}) };
  const run = (args: Partial<PhasesArgs> & { action?: string }) => phasesCommand({ json: false, ...args }, deps);
  return { run, merged, get state() { return state; } };
}

describe("factory phases (command module)", () => {
  it("run uses the plan id of .factory/app.json, builds and merges every phase, and exits 0", async () => {
    const t = setup([record("approved")], [opened(1, "low"), opened(2, "low")], "p-shop");
    const r = await t.run({ action: "run" });
    expect([r.code, r.stderr]).toEqual([0, false]);
    expect(r.output).toContain("p1  merged");
    expect(r.output).toContain("All phases are done.");
    expect(t.merged).toHaveLength(2);
  });

  it("run moves the plan's build record (the one the panel shows) to building and then to how the run ended", async () => {
    const saved: Record<string, BuildStatus> = { "p-shop": { status: "waiting-human", project: "shop", dir: "/repo/shop", startedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-04T00:10:00.000Z" } };
    const seen: string[] = [];
    const build: BuildStatusStore = { load: async (id) => saved[id], save: async (id, s) => void (seen.push(s.status), (saved[id] = s)) };
    const t = setup([record("approved")], [opened(1, "low"), opened(2, "high")], "p-shop", build);
    const r = await t.run({ action: "run" });
    expect(r.code).toBe(1);
    expect(seen).toEqual(["building-phases", "waiting-human"]);
    expect(saved["p-shop"]).toMatchObject({ status: "waiting-human", project: "shop", dir: "/repo/shop", startedAt: "2026-12-04T00:00:00.000Z" });
    expect(saved["p-shop"]?.pid).toBe(process.pid);
  });

  it("run leaves the build record alone when the owner decided the phase while its advice was prepared", async () => {
    const saved: Record<string, BuildStatus> = { "p-shop": { status: "waiting-human", project: "shop", startedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-04T00:10:00.000Z" } };
    const seen: string[] = [];
    const build: BuildStatusStore = { load: async (id) => saved[id], save: async (id, s) => void (seen.push(s.status), (saved[id] = s)) };
    let t!: ReturnType<typeof setup>;
    const options = [{ label: "a", tradeoffs: "a", why: "a" }, { label: "b", tradeoffs: "b", why: "b" }];
    const advisor = {
      advise: async () => {
        await t.run({ action: "resolve", phase: "p2", decision: "retry", answer: "do b" });
        return { output: { decisions: [{ question: "?", options, recommended: 0 }] }, costUsd: 0.1, model: "m" };
      },
    };
    t = setup([record("approved")], [opened(1, "low"), opened(2, "high")], "p-shop", build, advisor);
    const r = await t.run({ action: "run" });
    expect(seen).toEqual(["building-phases"]);
    expect(r.code).toBe(0);
    expect(r.output).toContain("Phase p2 was decided while its advice was prepared");
  });

  it("run writes no build record for a plan that has none (an app not built from the panel)", async () => {
    const saved: Record<string, BuildStatus> = {};
    const build: BuildStatusStore = { load: async (id) => saved[id], save: async (id, s) => void (saved[id] = s) };
    const t = setup([record("approved")], [opened(1, "low"), opened(2, "low")], "p-shop", build);
    expect((await t.run({ action: "run" })).code).toBe(0);
    expect(saved).toEqual({});
  });

  it("run stops at a high-risk phase, exits 1 and says how to resolve it", async () => {
    const t = setup([record("approved")], [opened(1, "high")], "p-shop");
    const r = await t.run({ action: "run" });
    expect(r.code).toBe(1);
    expect(r.output).toContain("p1  waiting-human");
    expect(r.output).toContain("factory phases resolve --project <name> --phase p1 --decision merge|merged|retry|skip");
    expect(t.merged).toEqual([]);
  });

  it("run takes --plan over app.json, and fails clearly when there is no plan id or the plan is unapproved", async () => {
    expect(await setup([record("approved")], [opened(1, "low"), opened(2, "low")], "other").run({ action: "run", plan: "p-shop" })).toMatchObject({ code: 0 });
    expect(await setup([record("approved")], []).run({ action: "run" })).toEqual({ code: 1, output: "No plan id: pass --plan <id> or create the app first (.factory/app.json not found).", stderr: true });
    expect(await setup([record("draft")], [], "p-shop").run({ action: "run" })).toEqual({ code: 1, output: "Plan p-shop is not approved; approve it before building the phases.", stderr: true });
    expect(await setup([], [], "ghost").run({ action: "run" })).toEqual({ code: 1, output: 'Plan "ghost" not found. List plans with: factory plan list', stderr: true });
  });

  it("status prints the phases or JSON, and says so when nothing ran", async () => {
    const t = setup([record("approved")], [opened(1, "high")], "p-shop");
    expect((await t.run({ action: "status" })).output).toBe("No phases have run yet. Start with: factory phases run --project <name>");
    await t.run({ action: "run" });
    const text = await t.run({ action: "status" });
    expect(text.code).toBe(0);
    expect(text.output).toContain("p1  waiting-human");
    expect(text.output).toContain("high risk");
    expect(text.output).toContain("p2  pending");
    expect(JSON.parse((await t.run({ action: "status", json: true })).output)).toMatchObject({ planId: "p-shop", phases: [{ id: "p1", status: "waiting-human" }, { id: "p2", status: "pending" }] });
  });

  it("resolve applies the human decision and validates its arguments", async () => {
    const t = setup([record("approved")], [opened(1, "high")], "p-shop");
    await t.run({ action: "run" });
    expect(await t.run({ action: "resolve", decision: "merged" })).toEqual({ code: 1, output: "resolve needs --phase <id>.", stderr: true });
    expect(await t.run({ action: "resolve", phase: "p1", decision: "nope" })).toEqual({ code: 1, output: 'resolve needs --decision merge|merged|retry|skip, got "nope".', stderr: true });
    expect(await t.run({ action: "resolve", phase: "p2", decision: "skip" })).toEqual({ code: 1, output: 'Phase "p2" is pending, not waiting-human.', stderr: true });
    const r = await t.run({ action: "resolve", phase: "p1", decision: "skip" });
    expect([r.code, r.stderr]).toEqual([0, false]);
    expect(r.output).toContain("p1  skipped");
    expect(t.state?.phases.map((p) => p.status)).toEqual(["skipped", "pending"]);
  });

  it("resolve --decision merge merges the waiting phase's PR through the command's merger and marks it merged", async () => {
    const t = setup([record("approved")], [opened(1, "high")], "p-shop");
    await t.run({ action: "run" });
    const r = await t.run({ action: "resolve", phase: "p1", decision: "merge" });
    expect([r.code, r.stderr]).toEqual([0, false]);
    expect(r.output).toContain("p1  merged");
    expect(t.merged).toEqual(["https://github.com/acme/shop/pull/1"]);
  });

  it("rejects an unknown action with the usage", async () => {
    const r = await setup([], []).run({ action: "boom" });
    expect(r.code).toBe(1);
    expect(r.output).toContain("factory phases run --project <name> [--plan <id>]");
  });
});
