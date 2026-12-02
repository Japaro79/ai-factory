import { describe, expect, it } from "vitest";
import { approvePlan, revisePlan, startPlan } from "../../src/application/planSession.ts";
import { AgentFailure, type AgentResult, type AuditEvent, type PlanStore, type Planner } from "../../src/application/ports.ts";
import type { Plan, PlanRecord } from "../../src/domain/plan.ts";
import { plan } from "../domain/planFixture.ts";
import { FakeMemory } from "./fakes.ts";

class MemoryStore implements PlanStore {
  records = new Map<string, PlanRecord>();
  saves = 0;
  async save(r: PlanRecord) {
    this.saves++;
    this.records.set(r.id, structuredClone(r));
  }
  async load(id: string) {
    return this.records.get(id);
  }
  async list() {
    return [...this.records.values()];
  }
}

class FakePlanner implements Planner {
  calls: unknown[] = [];
  next: () => Plan | Error = () => plan();
  private answer(): AgentResult<Plan> {
    const r = this.next();
    if (r instanceof Error) throw r;
    return { output: r, costUsd: 0.5, model: "fake" };
  }
  async propose(input: unknown) {
    this.calls.push(input);
    return this.answer();
  }
  async revise(input: unknown) {
    this.calls.push(input);
    return this.answer();
  }
}

const at = new Date("2026-12-02T10:00:00Z");
function setup() {
  const planner = new FakePlanner();
  const store = new MemoryStore();
  const events: AuditEvent[] = [];
  return { planner, store, events, deps: { planner, store, now: () => at, audit: { record: async (e: AuditEvent) => void events.push(e) } } };
}

describe("plan session", () => {
  it("starts a plan: stores v1 as a draft and audits it", async () => {
    const { deps, store, planner, events } = setup();
    const r = await startPlan({ idea: "  a shop  ", platform: "pc" }, deps);
    expect(r).toMatchObject({ idea: "a shop", platform: "pc", status: "draft", versions: [{ version: 1, request: "a shop" }] });
    expect(await store.load(r.id)).toEqual(r);
    expect(planner.calls).toEqual([{ idea: "a shop", platform: "pc", lessons: [] }]);
    expect(events).toMatchObject([{ taskId: r.id, step: "plan-propose", outcome: "ok", model: "fake", costUsd: 0.5 }]);
  });

  it("gives a second plan with the same idea and instant a different id", async () => {
    const { deps } = setup();
    const a = await startPlan({ idea: "a shop", platform: "pc" }, deps);
    const b = await startPlan({ idea: "a shop", platform: "pc" }, deps);
    expect(b.id).toBe(`${a.id}-2`);
  });

  it("stores nothing when the planner fails or returns an invalid plan", async () => {
    const { deps, store, planner, events } = setup();
    planner.next = () => new AgentFailure("agent ended with error_max_turns", 1.25);
    await expect(startPlan({ idea: "a shop", platform: "pc" }, deps)).rejects.toThrow("error_max_turns");
    planner.next = () => plan({ phases: [] });
    await expect(startPlan({ idea: "a shop", platform: "pc" }, deps)).rejects.toThrow("no phases");
    planner.next = () => plan({ platform: "mobile" });
    await expect(startPlan({ idea: "a shop", platform: "pc" }, deps)).rejects.toThrow("requested platform");
    expect(store.saves).toBe(0);
    expect(events.map((e) => [e.outcome, e.costUsd])).toEqual([["error", 1.25], ["error", 0.5], ["error", 0.5]]);
  });

  it("recalls lessons before planning and never stops when recalling fails", async () => {
    const { deps, planner } = setup();
    const memory = new FakeMemory();
    await startPlan({ idea: "a shop", platform: "pc" }, { ...deps, memory });
    expect(planner.calls[0]).toMatchObject({ lessons: [] });
    const broken = { save: async () => {}, recall: async () => Promise.reject(new Error("disk")) };
    const r = await startPlan({ idea: "other", platform: "pc" }, { ...deps, memory: broken });
    expect(r.versions).toHaveLength(1);
    expect(planner.calls[1]).toMatchObject({ lessons: [] });
  });

  it("passes recalled lessons to the planner", async () => {
    const { deps, planner } = setup();
    const lesson = { title: "Pin versions", problem: "p", fix: "f", stack: "any", tags: [], source: "acme/x" };
    await startPlan({ idea: "a shop", platform: "pc" }, { ...deps, memory: { save: async () => {}, recall: async () => [lesson] } });
    expect(planner.calls[0]).toMatchObject({ lessons: [lesson] });
  });

  it("revises into v2 and v3 with the feedback, the earlier feedback and the current plan", async () => {
    const { deps, store, planner } = setup();
    const v1 = await startPlan({ idea: "a shop", platform: "pc" }, deps);
    planner.next = () => plan({ summary: "v2" });
    const v2 = await revisePlan({ id: v1.id, feedback: " add login " }, deps);
    planner.next = () => plan({ summary: "v3" });
    const v3 = await revisePlan({ id: v1.id, feedback: "add dark mode" }, deps);
    expect(v2.versions.map((v) => v.request)).toEqual(["a shop", "add login"]);
    expect(v3.versions.map((v) => v.plan.summary)).toEqual(["A shop app", "v2", "v3"]);
    expect(planner.calls[2]).toMatchObject({ feedback: "add dark mode", history: ["add login"], current: { summary: "v2" } });
    expect((await store.load(v1.id))!.versions).toHaveLength(3);
  });

  it("refuses to revise an approved or unknown plan, and stores nothing on a failed revision", async () => {
    const { deps, store, planner } = setup();
    const v1 = await startPlan({ idea: "a shop", platform: "pc" }, deps);
    planner.next = () => plan({ phases: [] });
    await expect(revisePlan({ id: v1.id, feedback: "x" }, deps)).rejects.toThrow("no phases");
    expect((await store.load(v1.id))!.versions).toHaveLength(1);
    await approvePlan({ id: v1.id }, deps);
    const before = planner.calls.length;
    await expect(revisePlan({ id: v1.id, feedback: "x" }, deps)).rejects.toThrow("already approved; it cannot be revised");
    expect(planner.calls).toHaveLength(before);
    await expect(revisePlan({ id: "nope", feedback: "x" }, deps)).rejects.toThrow('Unknown plan "nope"');
  });

  it("approves a chosen version and refuses an unknown version or a second approval", async () => {
    const { deps, store } = setup();
    const v1 = await startPlan({ idea: "a shop", platform: "pc" }, deps);
    await revisePlan({ id: v1.id, feedback: "more" }, deps);
    await expect(approvePlan({ id: v1.id, version: 5 }, deps)).rejects.toThrow("has no version 5");
    expect((await store.load(v1.id))!.status).toBe("draft");
    expect(await approvePlan({ id: v1.id, version: 1 }, deps)).toMatchObject({ status: "approved", approvedVersion: 1 });
    await expect(approvePlan({ id: v1.id }, deps)).rejects.toThrow("already approved");
  });
});
