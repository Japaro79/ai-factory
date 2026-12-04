import { describe, expect, it } from "vitest";
import { plannerProposePrompt, plannerRevisePrompt, SYSTEM_PLANNER } from "../../src/adapters/prompts.ts";
import { BUILDABLE_STACKS } from "../../src/domain/scaffold.ts";

describe("the planner prompts name the stacks the factory can build", () => {
  const propose = plannerProposePrompt({ idea: "an app", platform: "pc", lessons: [] });
  const revise = plannerRevisePrompt({ idea: "an app", platform: "pc", current: {}, feedback: "x", history: [], lessons: [] });

  it("lists every buildable stack in both prompts and asks for one of them", () => {
    expect(BUILDABLE_STACKS.map((s) => s.name)).toEqual(["TypeScript + Node.js", "TypeScript + Expo (React Native)", "TypeScript + Electron"]);
    for (const prompt of [propose, revise]) {
      for (const s of BUILDABLE_STACKS) expect(prompt).toContain(`- ${s.name}: ${s.use}`);
      expect(prompt).toMatch(/stack\.name must be exactly one of the names above/);
    }
  });

  it("keeps the system prompt rule that the user never chooses the technology", () => {
    expect(SYSTEM_PLANNER).toContain("The user never chooses the technology");
  });
});
