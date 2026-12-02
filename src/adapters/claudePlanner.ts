import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult, Planner } from "../application/ports.ts";
import type { Plan } from "../domain/plan.ts";
import { runAgent, type AgentSettings, type RunOptions } from "./claudeAgents.ts";
import { planSchema } from "./planStore.ts";
import { plannerProposePrompt, plannerRevisePrompt, SYSTEM_PLANNER } from "./prompts.ts";

type Runner = (opts: RunOptions<typeof planSchema>) => Promise<AgentResult<Plan>>;

/**
 * Plans with a Claude agent that has no tools at all (so nothing new goes through the tool guard): it only reads the
 * prompt. It runs in a fresh empty temp folder that is removed afterwards. `run` is a seam for tests.
 */
export class ClaudePlanner implements Planner {
  constructor(
    private readonly settings: AgentSettings,
    private readonly run: Runner = runAgent,
  ) {}

  propose(input: Parameters<Planner["propose"]>[0]): Promise<AgentResult<Plan>> {
    return this.call(plannerProposePrompt(input));
  }

  revise(input: Parameters<Planner["revise"]>[0]): Promise<AgentResult<Plan>> {
    return this.call(plannerRevisePrompt(input));
  }

  private async call(prompt: string): Promise<AgentResult<Plan>> {
    const cwd = await mkdtemp(join(tmpdir(), "factory-plan-"));
    try {
      return await this.run({ prompt, systemAppend: SYSTEM_PLANNER, cwd, settings: this.settings, allowedTools: [], readRoots: [], schema: planSchema });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
