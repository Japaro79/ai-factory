import { resolvePhase, runPhases, type PhaseRunnerDeps, type PhaseRunResult } from "../application/phaseRunner.ts";
import { recordBuild } from "../application/buildStatus.ts";
import type { BuildStatusStore, PlanStore } from "../application/ports.ts";
import { HUMAN_DECISIONS, type HumanDecision, type PhaseRunState } from "../domain/phases.ts";
import type { CommandResult } from "./plan.ts";

export const PHASES_USAGE = `factory phases run --project <name> [--plan <id>]
factory phases status --project <name> [--json]
factory phases resolve --project <name> --phase <id> --decision merge|merged|retry|skip [--answer "<text>"]`;

export interface PhasesArgs {
  action?: string;
  /** Plan id from --plan; when missing, the one in <repo>/.factory/app.json. */
  plan?: string;
  phase?: string;
  decision?: string;
  /** With retry: the owner's answer to why the phase stopped; the next run follows it. */
  answer?: string;
  json: boolean;
}

export interface PhasesCommandDeps extends PhaseRunnerDeps {
  plans: PlanStore;
  /** The plan id the app was created from (<repo>/.factory/app.json), when there is one. */
  readAppPlanId(repoPath: string): Promise<string | undefined>;
  /** The plan's build record the panel shows; updated only when the app was built from the panel (a record exists). */
  build?: BuildStatusStore;
}

const fail = (message: string): CommandResult => ({ code: 1, output: message, stderr: true });

function render(state: PhaseRunState): string {
  const lines = [`Plan ${state.planId} v${state.planVersion}`];
  for (const p of state.phases) {
    const detail = [p.prUrl, p.risk ? `risk ${p.risk}` : undefined, p.reason].filter(Boolean).join("  ");
    lines.push(`${p.id}  ${p.status}${detail ? `  ${detail}` : ""}`);
  }
  return lines.join("\n");
}

function summary(result: PhaseRunResult): CommandResult {
  const text = render(result.state);
  if (result.superseded) {
    return { code: 0, output: `${text}\n\nPhase ${result.superseded} was decided while its advice was prepared or while it was built; the run that follows that decision reports from here.`, stderr: false };
  }
  if (result.status === "done") return { code: 0, output: `${text}\n\nAll phases are done.`, stderr: false };
  if (result.status === "pending") return { code: 0, output: `${text}\n\nContinue with: factory phases run --project <name>`, stderr: false };
  const waiting = result.state.phases.find((p) => p.status === "waiting-human")!;
  const help = `Stopped at phase ${waiting.id}: a human decides. Read its PR, then run:\nfactory phases resolve --project <name> --phase ${waiting.id} --decision merge|merged|retry|skip`;
  return { code: 1, output: `${text}\n\n${help}`, stderr: false };
}

/** `factory phases run|status|resolve`: build the phases of an approved plan; low-risk, fully approved phases merge on their own. */
export async function phasesCommand(args: PhasesArgs, deps: PhasesCommandDeps): Promise<CommandResult> {
  try {
    if (args.action === "run") {
      const id = args.plan ?? (await deps.readAppPlanId(deps.repoPath));
      if (!id) return fail("No plan id: pass --plan <id> or create the app first (.factory/app.json not found).");
      const record = await deps.plans.load(id);
      if (!record) return fail(`Plan "${id}" not found. List plans with: factory plan list`);
      const build = deps.build && (await deps.build.load(id).catch(() => undefined)) ? deps.build : undefined;
      const note = (patch: Parameters<typeof recordBuild>[2]) => (build ? recordBuild(build, id, patch).catch(() => undefined) : undefined);
      await note({ status: "building-phases", pid: process.pid });
      let result: PhaseRunResult;
      try {
        result = await runPhases({ record }, deps);
      } catch (error) {
        await note({ status: "failed", error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      // A superseded run's phase was decided meanwhile, and the run that decision started owns the build record now.
      if (!result.superseded) await note({ status: result.status === "done" ? "done" : result.status === "waiting-human" ? "waiting-human" : "failed", error: result.status === "pending" ? "The phases did not finish." : undefined });
      return summary(result);
    }
    if (args.action === "status") {
      const state = await deps.store.load(deps.repoPath);
      if (!state) return { code: 0, output: "No phases have run yet. Start with: factory phases run --project <name>", stderr: false };
      return { code: 0, output: args.json ? JSON.stringify(state, null, 2) : render(state), stderr: false };
    }
    if (args.action === "resolve") {
      if (!args.phase) return fail("resolve needs --phase <id>.");
      if (!(HUMAN_DECISIONS as readonly string[]).includes(args.decision ?? "")) return fail(`resolve needs --decision merge|merged|retry|skip, got "${args.decision ?? ""}".`);
      return summary(await resolvePhase(deps.repoPath, args.phase, args.decision as HumanDecision, deps, args.answer));
    }
    return fail(`phases needs "run", "status" or "resolve".\n\n${PHASES_USAGE}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
