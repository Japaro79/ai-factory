import { describe, expect, it } from "vitest";
import { addVersion, approve, isPlatform, planId, renderPlanMarkdown, validatePlan, type PlanRecord } from "../../src/domain/plan.ts";
import { plan } from "./planFixture.ts";

const now = new Date("2026-12-02T10:20:30.456Z");
const draft = (): PlanRecord => ({ id: "x", idea: "shop", platform: "pc", status: "draft", versions: [{ version: 1, plan: plan(), request: "shop", createdAt: now.toISOString() }] });

describe("plan domain rules", () => {
  it("builds a file-safe id from the timestamp and a slug of the idea", () => {
    expect(planId("A Todo list: for the Acme team!", now)).toBe("20261202-102030-a-todo-list-for-the-acme-team");
    expect(planId("???", now)).toBe("20261202-102030-plan");
    expect(planId("x".repeat(80), now).length).toBeLessThanOrEqual(16 + 30);
  });

  it("accepts only pc, mobile or both as platform", () => {
    expect(["pc", "mobile", "both"].every(isPlatform)).toBe(true);
    expect(isPlatform("web")).toBe(false);
  });

  it("rejects a plan with no phases, duplicate phase ids or another platform", () => {
    expect(() => validatePlan(plan())).not.toThrow();
    expect(() => validatePlan(plan({ phases: [] }))).toThrow("Invalid plan: it has no phases.");
    const phase = { id: "p1", title: "t", goal: "g", tasks: [] };
    expect(() => validatePlan(plan({ phases: [phase, phase] }))).toThrow('Invalid plan: duplicate phase id "p1".');
    expect(() => validatePlan(plan(), "mobile")).toThrow('it targets "pc" but the requested platform is "mobile"');
  });

  it("adds versions in order and refuses once approved", () => {
    const next = addVersion(draft(), plan({ summary: "v2" }), "more", now);
    expect(next.versions.map((v) => [v.version, v.request])).toEqual([[1, "shop"], [2, "more"]]);
    expect(draft().versions).toHaveLength(1);
    expect(() => addVersion(approve(next), plan(), "late", now)).toThrow("already approved; it cannot be revised");
  });

  it("approves the latest version by default, or a given one, and refuses unknown or repeated approvals", () => {
    const two = addVersion(draft(), plan(), "more", now);
    expect(approve(two)).toMatchObject({ status: "approved", approvedVersion: 2 });
    expect(approve(two, 1).approvedVersion).toBe(1);
    expect(() => approve(two, 3)).toThrow("has no version 3");
    expect(() => approve(approve(two))).toThrow("already approved (v2)");
  });

  it("renders the human-readable version file", () => {
    const md = renderPlanMarkdown(draft(), 1);
    for (const part of ["# Plan x - v1", "Platform: pc", "TypeScript + Electron: One codebase", "- Catalog: Browse items", "- Item: id, title", "### p1. Skeleton", "- scaffold", "- scope"]) expect(md).toContain(part);
    expect(() => renderPlanMarkdown(draft(), 2)).toThrow("has no version 2");
  });
});
