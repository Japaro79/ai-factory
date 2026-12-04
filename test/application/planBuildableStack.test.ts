import { describe, expect, it } from "vitest";
import { approvePlan, revisePlan, startPlan } from "../../src/application/planSession.ts";
import type { AgentResult, PlanStore, Planner } from "../../src/application/ports.ts";
import type { Plan, PlanRecord } from "../../src/domain/plan.ts";
import { plan } from "../domain/planFixture.ts";

class MemoryStore implements PlanStore {
  records = new Map<string, PlanRecord>();
  async save(r: PlanRecord) {
    this.records.set(r.id, structuredClone(r));
  }
  async load(id: string) {
    return this.records.get(id);
  }
  async list() {
    return [...this.records.values()];
  }
}

function setup(stacks: string[]) {
  const queue = [...stacks];
  const answer = (): AgentResult<Plan> => ({ output: { ...plan(), stack: { name: queue.shift()!, reason: "because" } }, costUsd: 0, model: "fake" });
  const planner: Planner = { propose: async () => answer(), revise: async () => answer() };
  const store = new MemoryStore();
  return { store, deps: { planner, store, now: () => new Date("2026-12-04T10:00:00Z") } };
}

describe("approving a plan whose stack the factory cannot build", () => {
  it("refuses it, names the stack and the stacks it can build, and leaves the plan a draft", async () => {
    const { deps, store } = setup(["C# with .NET 8 and WPF"]);
    const v1 = await startPlan({ idea: "a desktop overlay", platform: "pc" }, deps);
    await expect(approvePlan({ id: v1.id }, deps)).rejects.toThrow(
      /stack "C# with \.NET 8 and WPF".*cannot build.*TypeScript.*Expo.*Electron.*factory plan revise/s,
    );
    expect((await store.load(v1.id))!.status).toBe("draft");
  });

  it("checks the version being approved, not only the latest", async () => {
    const { deps, store } = setup(["TypeScript + Electron", "C# with .NET 8 and WPF"]);
    const v1 = await startPlan({ idea: "a desktop overlay", platform: "pc" }, deps);
    await revisePlan({ id: v1.id, feedback: "use C#" }, deps);
    await expect(approvePlan({ id: v1.id }, deps)).rejects.toThrow("cannot build");
    const approved = await approvePlan({ id: v1.id, version: 1 }, deps);
    expect(approved).toMatchObject({ status: "approved", approvedVersion: 1 });
    expect((await store.load(v1.id))!.status).toBe("approved");
  });

  it("still approves every stack the factory has a template for", async () => {
    for (const stack of ["TypeScript + Electron", "TypeScript + Expo (React Native)", "Node.js with TypeScript"]) {
      const { deps } = setup([stack]);
      const v1 = await startPlan({ idea: "an app", platform: "pc" }, deps);
      await expect(approvePlan({ id: v1.id }, deps)).resolves.toMatchObject({ status: "approved" });
    }
  });
});
