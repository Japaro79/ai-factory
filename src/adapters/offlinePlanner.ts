import type { AgentResult, Planner } from "../application/ports.ts";
import type { Plan, Platform } from "../domain/plan.ts";

const STACKS: Record<Platform, { name: string; reason: string }> = {
  pc: { name: "TypeScript + Electron", reason: "One TypeScript codebase that runs as a desktop app on Windows, macOS and Linux." },
  mobile: { name: "TypeScript + Expo (React Native)", reason: "One TypeScript codebase for Android and iOS, with a fast way to try the app on a phone." },
  both: { name: "TypeScript + Expo with web/desktop target", reason: "One TypeScript codebase that covers phones and, through the web target, computers." },
};

const sentence = (text: string) => text.trim().replace(/\s+/g, " ");

/** Deterministic template planner for --dry-run (A2): no AI, no cost, same input gives the same plan. */
export class OfflinePlanner implements Planner {
  async propose(input: { idea: string; platform: Platform }): Promise<AgentResult<Plan>> {
    const idea = sentence(input.idea);
    const plan: Plan = {
      summary: `An app for ${input.platform === "both" ? "phones and computers" : input.platform === "pc" ? "computers" : "phones"}: ${idea}`,
      platform: input.platform,
      stack: STACKS[input.platform],
      features: [
        { name: "Main screen", description: `The place where the app does its main job: ${idea}` },
        { name: "Settings", description: "Basic preferences and an about page." },
      ],
      data: [{ name: "Item", fields: ["id", "title", "createdAt"] }],
      phases: [
        { id: "p1", title: "Skeleton", goal: "A runnable app with its main screen and local storage.", tasks: ["Scaffold the project", "Build the main screen", "Store data locally"] },
        { id: "p2", title: "Polish", goal: "Settings, error states and a release build.", tasks: ["Add settings", "Handle errors and empty states", "Produce an installable build"] },
      ],
      risks: ["The idea is only a short text: details may be missing.", "Scope can grow; keep each phase small."],
    };
    return { output: plan, costUsd: 0, model: "offline" };
  }

  async revise(input: { current: Plan; feedback: string }): Promise<AgentResult<Plan>> {
    const phases = input.current.phases.map((p) => ({ ...p, tasks: [...p.tasks] }));
    phases[phases.length - 1]!.tasks.push(`Feedback: ${sentence(input.feedback)}`);
    return { output: { ...input.current, phases }, costUsd: 0, model: "offline" };
  }
}
