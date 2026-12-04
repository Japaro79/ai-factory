import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentFailure, type AgentResult, type PhaseAdvisor } from "../application/ports.ts";
import type { AdviceDecision } from "../domain/phases.ts";
import { runAgent, type AgentSettings, type RunOptions } from "./claudeAgents.ts";
import { adviceDecisionSchema } from "./phaseStateStore.ts";
import { advisorPrompt, SYSTEM_ADVISOR } from "./prompts.ts";

/** The most one advice call may spend, in US dollars. */
export const ADVICE_BUDGET_USD = 0.5;
/** The longest one advice call may take before it is aborted. */
export const ADVICE_TIMEOUT_MS = 120_000;
export const ADVICE_SETTINGS: AgentSettings = { model: "claude-sonnet-5-5", effort: "medium", maxTurns: 3, maxBudgetUsd: ADVICE_BUDGET_USD };

export const adviceOutputSchema = z.object({ decisions: z.array(adviceDecisionSchema).min(1) });

type Runner = (opts: RunOptions<typeof adviceOutputSchema>) => Promise<AgentResult<{ decisions: AdviceDecision[] }>>;

/**
 * Advises the owner on a waiting phase with a Claude agent that has no tools, under a cost cap and a wall-clock timeout,
 * in a fresh empty temp folder that is removed afterwards. `run` is a seam for tests.
 */
export class ClaudeAdvisor implements PhaseAdvisor {
  constructor(
    private readonly settings: AgentSettings = ADVICE_SETTINGS,
    private readonly run: Runner = runAgent,
    private readonly timeoutMs: number = ADVICE_TIMEOUT_MS,
  ) {}

  async advise(input: Parameters<PhaseAdvisor["advise"]>[0]): Promise<AgentResult<{ decisions: AdviceDecision[] }>> {
    const cwd = await mkdtemp(join(tmpdir(), "factory-advice-"));
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), this.timeoutMs);
    try {
      return await this.run({ prompt: advisorPrompt(input), systemAppend: SYSTEM_ADVISOR, cwd, settings: this.settings, allowedTools: [], readRoots: [], schema: adviceOutputSchema, abortController });
    } catch (error) {
      if (abortController.signal.aborted) {
        // An aborted session never reports its cost; unless the error carries one, the spend is bounded by the call's cap.
        const known = error instanceof AgentFailure && error.costUsd > 0 ? error.costUsd : (this.settings.maxBudgetUsd ?? 0);
        throw new AgentFailure(`the advice call timed out after ${Math.round(this.timeoutMs / 1000)} s`, known);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
