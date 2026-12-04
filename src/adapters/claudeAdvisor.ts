import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AgentResult, PhaseAdvisor } from "../application/ports.ts";
import type { AdviceDecision } from "../domain/phases.ts";
import { runAgent, type AgentSettings, type RunOptions } from "./claudeAgents.ts";
import { adviceDecisionSchema } from "./phaseStateStore.ts";
import { advisorPrompt, SYSTEM_ADVISOR } from "./prompts.ts";

/** The most one advice call may spend, in US dollars. */
export const ADVICE_BUDGET_USD = 0.5;
export const ADVICE_SETTINGS: AgentSettings = { model: "claude-sonnet-5-5", effort: "medium", maxTurns: 3, maxBudgetUsd: ADVICE_BUDGET_USD };

export const adviceOutputSchema = z.object({ decisions: z.array(adviceDecisionSchema).min(1) });

type Runner = (opts: RunOptions<typeof adviceOutputSchema>) => Promise<AgentResult<{ decisions: AdviceDecision[] }>>;

/**
 * Advises the owner on a waiting phase with a Claude agent that has no tools, under a cost cap, in a fresh empty temp
 * folder that is removed afterwards. `run` is a seam for tests.
 */
export class ClaudeAdvisor implements PhaseAdvisor {
  constructor(
    private readonly settings: AgentSettings = ADVICE_SETTINGS,
    private readonly run: Runner = runAgent,
  ) {}

  async advise(input: Parameters<PhaseAdvisor["advise"]>[0]): Promise<AgentResult<{ decisions: AdviceDecision[] }>> {
    const cwd = await mkdtemp(join(tmpdir(), "factory-advice-"));
    try {
      return await this.run({ prompt: advisorPrompt(input), systemAppend: SYSTEM_ADVISOR, cwd, settings: this.settings, allowedTools: [], readRoots: [], schema: adviceOutputSchema });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
