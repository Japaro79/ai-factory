import { parseArgs } from "node:util";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPhaseStateStore } from "../../src/adapters/phaseStateStore.ts";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { JsonPlanStore } from "../../src/adapters/planStore.ts";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { localActions } from "../../src/dashboard/actions.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";

let dir: string;
let spawned: string[][];
let audits: unknown[];
let planners: boolean[];

const actions = () =>
  localActions({
    plans: new JsonPlanStore(join(dir, "plans")),
    registry: new ProjectRegistry(join(dir, "projects.json")),
    phaseStore: new JsonPhaseStateStore(),
    planner: ({ dryRun }) => {
      planners.push(dryRun);
      return new OfflinePlanner();
    },
    auditFor: () => ({ record: async (e) => void audits.push(e) }),
    spawnFactory: (args) => void spawned.push(args),
  });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-actions-"));
  spawned = [];
  audits = [];
  planners = [];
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
});
