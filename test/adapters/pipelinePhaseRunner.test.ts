import { describe, expect, it } from "vitest";
import { phaseRequest, PipelinePhaseRunner } from "../../src/adapters/pipelinePhaseRunner.ts";
import type { FactoryConfig } from "../../src/config.ts";
import type { TaskOutcome } from "../../src/domain/types.ts";

const config = {} as FactoryConfig;
const phase = { id: "p1", title: "Skeleton", goal: "The app starts", tasks: ["scaffold", "add CI"] };
const outcome: TaskOutcome = { status: "failed", reason: "x", costUsd: 1 };

describe("PipelinePhaseRunner", () => {
  it("builds a text request from the phase and runs the existing pipeline with it", async () => {
    let seen: { text?: string; dryRun?: boolean } | undefined;
    let id: number | undefined;
    const runner = new PipelinePhaseRunner(
      config,
      { runsDir: "runs" },
      async (_c, options) => {
        seen = options;
        return { deps: {} as never, settings: {} as never };
      },
      async (externalId) => {
        id = externalId;
        return outcome;
      },
    );
    expect(await runner.run(phase)).toBe(outcome);
    expect(seen).toMatchObject({ dryRun: false, runsDir: "runs", text: "Phase p1: Skeleton\n\nGoal: The app starts\n\nTasks:\n- scaffold\n- add CI" });
    expect(id).toBe(0);
  });

  it("turns a provider that is not ready into a failed outcome without running anything", async () => {
    let ran = false;
    const runner = new PipelinePhaseRunner(config, { runsDir: "runs" }, async () => ({ error: "codex is not logged in" }), async () => ((ran = true), outcome));
    expect(await runner.run(phase)).toEqual({ status: "failed", reason: "codex is not logged in", costUsd: 0 });
    expect(ran).toBe(false);
  });

  it("omits the task list when the phase has none", () => {
    expect(phaseRequest({ ...phase, tasks: [] })).toBe("Phase p1: Skeleton\n\nGoal: The app starts");
  });
});
