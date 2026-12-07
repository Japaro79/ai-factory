import { parseArgs } from "node:util";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonBuildStatusStore } from "../../src/adapters/buildStatusStore.ts";
import { JsonPhaseStateStore } from "../../src/adapters/phaseStateStore.ts";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { JsonPlanStore } from "../../src/adapters/planStore.ts";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { localActions, type LocalActionsDeps } from "../../src/dashboard/actions.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve } from "../../src/domain/plan.ts";
import { plan } from "../domain/planFixture.ts";

let dir: string;
let spawned: string[][];
let audits: unknown[];
let planners: boolean[];
let advised: unknown[];

const depsOf = (): LocalActionsDeps => ({
    plans: new JsonPlanStore(join(dir, "plans")),
    registry: new ProjectRegistry(join(dir, "projects.json")),
    phaseStore: new JsonPhaseStateStore(),
    build: new JsonBuildStatusStore(join(dir, "plans")),
    planner: ({ dryRun }) => {
      planners.push(dryRun);
      return new OfflinePlanner();
    },
    auditFor: () => ({ record: async (e) => void audits.push(e) }),
    spawnFactory: (args) => void spawned.push(args),
    advisor: () => ({
      advise: async (input) => {
        advised.push(input);
        return { output: { decisions: [{ question: "Which?", options: [{ label: "A", tradeoffs: "a", why: "a" }, { label: "B", tradeoffs: "b", why: "b" }], recommended: 1 }] }, costUsd: 0.1, model: "m" };
      },
    }),
});
const actions = () => localActions(depsOf());

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-actions-"));
  spawned = [];
  audits = [];
  planners = [];
  advised = [];
  await mkdir(join(dir, "acme"), { recursive: true });
  await new ProjectRegistry(join(dir, "projects.json")).add({ name: "acme", repoPath: join(dir, "acme"), configPath: join(dir, "acme", ".factory", "project.json") });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("localActions", () => {
  it("plans offline, revises, lists and approves through the plan use cases", async () => {
    const a = actions();
    const first = await a.newIdea({ text: "a todo app for shops", platform: "pc", dryRun: true });
    expect(first.versions).toHaveLength(1);
    expect(planners).toEqual([true]);
    const second = await a.revisePlan({ id: first.id, text: "add a login", dryRun: true });
    expect(second.versions).toHaveLength(2);
    expect(await a.listPlans()).toEqual([{ id: first.id, platform: "pc", status: "draft", versions: 2, approvedVersion: null }]);
    expect((await a.getPlan(first.id)).versions).toHaveLength(2);
    const approved = await a.approvePlan({ id: first.id, version: 1 });
    expect(approved.approvedVersion).toBe(1);
    await expect(a.revisePlan({ id: first.id, text: "more", dryRun: true })).rejects.toThrow(/already approved/);
    await expect(a.getPlan("nope")).rejects.toThrow(/Unknown plan/);
  });

  it("lists projects without their config path", async () => {
    expect(await actions().listProjects()).toEqual([{ name: "acme", repoPath: join(dir, "acme") }]);
  });

  it("starts the pipeline for a registered project with fixed args, and refuses an unknown one", async () => {
    const a = actions();
    expect(await a.requestChange({ project: "acme", text: 'fix "the" footer; rm -rf /' })).toEqual({ started: true });
    expect(spawned).toEqual([["run", "--project", "acme", '--text=fix "the" footer; rm -rf /', "--no-dashboard"]]);
    await expect(a.requestChange({ project: "ghost", text: "x" })).rejects.toThrow(/Unknown project "ghost"/);
    expect(spawned).toHaveLength(1);
  });

  it("keeps request text that starts with a dash as the --text value for the CLI parser", async () => {
    await actions().requestChange({ project: "acme", text: "- add a login button" });
    const { values } = parseArgs({
      args: spawned[0]!.slice(1),
      options: { project: { type: "string" }, text: { type: "string" }, "no-dashboard": { type: "boolean" } },
    });
    expect(values).toEqual({ project: "acme", text: "- add a login button", "no-dashboard": true });
  });

  it("reads the phase state and resolves a waiting phase through resolvePhase", async () => {
    const a = actions();
    expect(await a.phaseStatus("acme")).toBeNull();
    const state: PhaseRunState = {
      planId: "p1",
      planVersion: 1,
      phases: [{ id: "phase-1", title: "Base", status: "waiting-human", reason: "needs a look", updatedAt: "2026-11-20T10:00:00Z" }],
    };
    await new JsonPhaseStateStore().save(join(dir, "acme"), state);
    expect((await a.phaseStatus("acme"))?.phases[0]?.status).toBe("waiting-human");
    const result = await a.resolvePhase({ project: "acme", phaseId: "phase-1", decision: "skip" });
    expect(result.state.phases[0]?.status).toBe("skipped");
    expect(audits).toHaveLength(1);
    await expect(a.resolvePhase({ project: "acme", phaseId: "phase-1", decision: "skip" })).rejects.toThrow();
    await expect(a.phaseStatus("ghost")).rejects.toThrow(/Unknown project/);
  });

  it("asks for a waiting phase's advice again with the owner's draft and stores it", async () => {
    const record = approve({ id: "p1", idea: "una tienda", platform: "pc", status: "draft", versions: [{ version: 1, plan: plan({ phases: [{ id: "phase-1", title: "Base", goal: "g", tasks: [] }] }), request: "x", createdAt: "2026-11-20T10:00:00Z" }] });
    await new JsonPlanStore(join(dir, "plans")).save(record);
    await new JsonPhaseStateStore().save(join(dir, "acme"), { planId: "p1", planVersion: 1, phases: [{ id: "phase-1", title: "Base", status: "waiting-human", reasons: ["high risk: x"], updatedAt: "2026-11-20T10:00:00Z" }] });
    const state = await actions().advisePhase({ project: "acme", phaseId: "phase-1", draft: "mi borrador" });
    expect(advised).toEqual([{ idea: "una tienda", phase: { id: "phase-1", title: "Base", goal: "g", tasks: [] }, reasons: ["high risk: x"], draft: "mi borrador" }]);
    expect(state.phases[0]?.advice?.decisions[0]?.recommended).toBe(1);
    expect((await new JsonPhaseStateStore().load(join(dir, "acme")))?.phases[0]?.advice?.costUsd).toBe(0.1);
    expect(audits).toMatchObject([{ step: "phase:advice", outcome: "ok", costUsd: 0.1 }]);
    await expect(actions().advisePhase({ project: "ghost", phaseId: "phase-1" })).rejects.toThrow(/Unknown project/);
  });

  it("continues the phase run after a decision that leaves phases to build, and only then", async () => {
    const a = actions();
    const base = { planId: "p1", planVersion: 1 };
    const waiting = { id: "phase-1", title: "Base", status: "waiting-human" as const, reason: "needs a look", updatedAt: "2026-11-20T10:00:00Z" };
    const next = { id: "phase-2", title: "More", status: "pending" as const, updatedAt: "2026-11-20T10:00:00Z" };
    await new JsonPhaseStateStore().save(join(dir, "acme"), { ...base, phases: [waiting, next] });
    expect((await a.resolvePhase({ project: "acme", phaseId: "phase-1", decision: "merged" })).status).toBe("pending");
    expect(spawned).toEqual([["phases", "run", "--project", "acme"]]);
    await new JsonPhaseStateStore().save(join(dir, "acme"), { ...base, phases: [waiting] });
    expect((await a.resolvePhase({ project: "acme", phaseId: "phase-1", decision: "skip" })).status).toBe("done");
    expect(spawned).toHaveLength(1);
  });

  it("merge merges the waiting phase's PR at its reviewed commit through the panel's merger, then continues the run", async () => {
    const merges: string[][] = [];
    const a = localActions({ ...depsOf(), merger: { merge: async (url, sha) => void merges.push([url, sha]) } });
    const waiting = { id: "phase-1", title: "Base", status: "waiting-human" as const, reason: "high risk", prUrl: "https://github.com/acme/app/pull/1", headSha: "abc1234", updatedAt: "2026-11-20T10:00:00Z" };
    const next = { id: "phase-2", title: "More", status: "pending" as const, updatedAt: "2026-11-20T10:00:00Z" };
    await new JsonPhaseStateStore().save(join(dir, "acme"), { planId: "p1", planVersion: 1, phases: [waiting, next] });
    expect((await a.resolvePhase({ project: "acme", phaseId: "phase-1", decision: "merge" })).status).toBe("pending");
    expect(merges).toEqual([["https://github.com/acme/app/pull/1", "abc1234"]]);
    expect(spawned).toEqual([["phases", "run", "--project", "acme"]]);
  });

  it("shows a waiting phase's pull request with the commit that was reviewed, and refuses a phase without one", async () => {
    const read: string[] = [];
    const pr = { url: "https://github.com/acme/app/pull/1", title: "t", state: "OPEN", body: "b", headSha: "def5678", additions: 1, deletions: 0, files: [], diff: "", diffTruncated: false };
    const a = localActions({ ...depsOf(), prReader: { read: async (url) => (read.push(url), pr) } });
    const waiting = { id: "phase-1", title: "Base", status: "waiting-human" as const, prUrl: pr.url, headSha: "abc1234", updatedAt: "2026-11-20T10:00:00Z" };
    const next = { id: "phase-2", title: "More", status: "pending" as const, updatedAt: "2026-11-20T10:00:00Z" };
    await new JsonPhaseStateStore().save(join(dir, "acme"), { planId: "p1", planVersion: 1, phases: [waiting, next] });
    expect(await a.phasePullRequest({ project: "acme", phaseId: "phase-1" })).toEqual({ ...pr, reviewedSha: "abc1234" });
    expect(read).toEqual([pr.url]);
    await expect(a.phasePullRequest({ project: "acme", phaseId: "phase-2" })).rejects.toThrow('Phase "phase-2" has no pull request.');
    await expect(a.phasePullRequest({ project: "acme", phaseId: "nope" })).rejects.toThrow('The plan has no phase "nope".');
    await expect(a.phasePullRequest({ project: "ghost", phaseId: "phase-1" })).rejects.toThrow(/Unknown project/);
  });

  describe("buildApp", () => {
    const build = () => new JsonBuildStatusStore(join(dir, "plans"));
    const approved = async (a = actions()) => {
      const plan = await a.newIdea({ text: "a todo app for shops", platform: "pc", dryRun: true });
      await a.approvePlan({ id: plan.id });
      return plan.id;
    };
    const input = (id: string, over: Record<string, string> = {}) => ({ id, name: "acme-shop", parent: dir, owner: "acme", ...over });

    it("writes build.json as starting and spawns the create command with --run-phases", async () => {
      const a = actions();
      const id = await approved(a);
      expect(await a.buildApp(input(id))).toEqual({ started: true });
      expect(spawned).toEqual([["create", id, "--name", "acme-shop", "--parent", dir, "--owner", "acme", "--run-phases"]]);
      expect(await build().load(id)).toMatchObject({ status: "starting", project: "acme-shop" });
      expect((await a.getPlan(id)).build).toMatchObject({ status: "starting", project: "acme-shop" });
    });

    it("refuses a plan that is not approved, spawning and writing nothing", async () => {
      const a = actions();
      const draft = await a.newIdea({ text: "a todo app for shops", platform: "pc", dryRun: true });
      await expect(a.buildApp(input(draft.id))).rejects.toThrow(/not approved/);
      expect(spawned).toEqual([]);
      expect(await build().load(draft.id)).toBeUndefined();
      expect((await a.getPlan(draft.id)).build).toBeNull();
    });

    it("refuses a second build while one is active, and allows a retry after a failure", async () => {
      const a = actions();
      const id = await approved(a);
      await a.buildApp(input(id));
      await expect(a.buildApp(input(id))).rejects.toThrow(/already running/);
      expect(spawned).toHaveLength(1);
      await build().save(id, { status: "failed", error: "boom", startedAt: "a", updatedAt: "b" });
      await a.buildApp(input(id, { name: "acme-two" }));
      expect(spawned).toHaveLength(2);
      expect(await build().load(id)).toMatchObject({ status: "starting", project: "acme-two" });
      expect((await build().load(id))?.error).toBeUndefined();
    });

    it("starts only one build when two requests for the same plan arrive at once", async () => {
      const a = actions();
      const id = await approved(a);
      const results = await Promise.allSettled([a.buildApp(input(id)), a.buildApp(input(id))]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/already running/);
      expect(spawned).toHaveLength(1);
    });

    it("allows a new build when the recorded build process is gone", async () => {
      const a = actions();
      const id = await approved(a);
      const now = new Date().toISOString();
      await build().save(id, { status: "building-phases", project: "acme-shop", pid: 2147483646, startedAt: now, updatedAt: now });
      expect((await a.getPlan(id)).build).toMatchObject({ status: "building-phases", running: false });
      await build().save(id, { status: "building-phases", project: "acme-shop", pid: process.pid, startedAt: now, updatedAt: now });
      expect((await a.getPlan(id)).build).toMatchObject({ running: true });
      await build().save(id, { status: "building-phases", project: "acme-shop", pid: 2147483646, startedAt: now, updatedAt: now });
      await a.buildApp(input(id));
      expect(spawned).toHaveLength(1);
    });

    it("refuses a bad name, owner or parent before writing or spawning", async () => {
      const a = actions();
      const id = await approved(a);
      await expect(a.buildApp(input(id, { name: "Acme_Shop" }))).rejects.toThrow(/Invalid project name/);
      await expect(a.buildApp(input(id, { owner: "-bad" }))).rejects.toThrow(/Invalid GitHub owner/);
      await expect(a.buildApp(input(id, { parent: "relative/dir" }))).rejects.toThrow(/absolute path/);
      await expect(a.buildApp(input(id, { parent: join(dir, "missing") }))).rejects.toThrow(/existing folder/);
      expect(spawned).toEqual([]);
      expect(await build().load(id)).toBeUndefined();
    });

    it("records a failed build when the process cannot be started", async () => {
      const a = localActions({ ...depsOf(), spawnFactory: () => {
          throw new Error("no node");
        } });
      const id = await approved(a);
      await expect(a.buildApp(input(id))).rejects.toThrow(/no node/);
      expect(await build().load(id)).toMatchObject({ status: "failed", error: "no node" });
    });
  });
});
