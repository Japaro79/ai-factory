import type { PhaseTaskRunner } from "../application/ports.ts";
import { runTask, type FactoryDeps, type FactorySettings } from "../application/runTask.ts";
import type { FactoryConfig } from "../config.ts";
import type { TaskOutcome } from "../domain/types.ts";
import { wireForRun, type WireOptions, type Wired } from "../wire.ts";

type Phase = Parameters<PhaseTaskRunner["run"]>[0];
type Wiring = (config: FactoryConfig, options: WireOptions) => Promise<Wired | { error: string }>;
type Pipeline = (externalId: number, deps: FactoryDeps, settings: FactorySettings) => Promise<TaskOutcome>;

/**
 * The text request one phase sends through the pipeline: its title first (it names the PR), then goal and tasks, and,
 * after a retry with an answer, why the previous run stopped and what the owner answered.
 */
export function phaseRequest(phase: Phase): string {
  return [
    `Phase ${phase.id}: ${phase.title}`,
    "",
    `Goal: ${phase.goal}`,
    ...(phase.tasks.length ? ["", "Tasks:", ...phase.tasks.map((t) => `- ${t}`)] : []),
    ...(phase.answer
      ? [
          ...(phase.answer.reasons.length ? ["", "A previous run of this phase stopped for the owner because:", ...phase.answer.reasons.map((r) => `- ${r}`)] : []),
          "",
          "The owner's answer (follow it; where it differs from the plan, it wins):",
          phase.answer.text,
        ]
      : []),
  ].join("\n");
}

/** Runs a phase through the existing pipeline (`runTask` wired for a text request); it adds no pipeline of its own. */
export class PipelinePhaseRunner implements PhaseTaskRunner {
  constructor(
    private readonly config: FactoryConfig,
    private readonly options: Omit<WireOptions, "text" | "dryRun">,
    private readonly wiring: Wiring = wireForRun,
    private readonly pipeline: Pipeline = runTask,
  ) {}

  async run(phase: Phase): Promise<TaskOutcome> {
    const wired = await this.wiring(this.config, { ...this.options, dryRun: false, text: phaseRequest(phase) });
    if ("error" in wired) return { status: "failed", reason: wired.error, costUsd: 0 };
    return this.pipeline(0, wired.deps, wired.settings);
  }
}
