import type { Plan } from "../../src/domain/plan.ts";

export const plan = (over: Partial<Plan> = {}): Plan => ({
  summary: "A shop app",
  platform: "pc",
  stack: { name: "TypeScript + Electron", reason: "One codebase for desktop." },
  features: [{ name: "Catalog", description: "Browse items" }],
  data: [{ name: "Item", fields: ["id", "title"] }],
  phases: [{ id: "p1", title: "Skeleton", goal: "Runs", tasks: ["scaffold"] }],
  risks: ["scope"],
  ...over,
});
