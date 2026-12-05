import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult, Planner } from "../application/ports.ts";
import type { Plan } from "../domain/plan.ts";
import { runAgent, type AgentSettings, type RunOptions } from "./claudeAgents.ts";
import { planSchema } from "./planStore.ts";
import { plannerProposePrompt, plannerRevisePrompt, SYSTEM_PLANNER } from "./prompts.ts";

/**
 * Continues the output list of the plan prompt: the delivery section the owner approves with the plan and `factory create`
 * writes into the project config. Kept apart from the shared prompt so a plan without it stays valid.
 */
export const DELIVERY_ASK = [
  "- delivery: how the finished app is checked and built, which the owner reads before approving and `factory deliver` later runs.",
  "  - platforms: follow the plan's platform (pc: windows, plus linux or macos only when you justify them; mobile: android and ios; both: all of these).",
  "  - smoke: one command that proves the built app starts, run from the repository root after the checks. It may keep running:",
  "    then set expectOutput to a regex its output must match, and timeoutSeconds. Without a command that proves it honestly, leave smoke out.",
  "  - builds: for each platform, a command that produces the installable and artifacts, the paths it produces, relative to the repository root",
  "    (never absolute, never containing ..).",
  "  Use commands from the stack's own tooling only, with no network installs beyond the project's own dependencies, and nothing destructive",
  "  (no deleting files outside build output, no force flags, no system changes). The owner will read these commands before approving.",
].join("\n");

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
    return this.call(`${plannerProposePrompt(input)}\n${DELIVERY_ASK}`);
  }

  revise(input: Parameters<Planner["revise"]>[0]): Promise<AgentResult<Plan>> {
    return this.call(`${plannerRevisePrompt(input)}\n${DELIVERY_ASK}`);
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
