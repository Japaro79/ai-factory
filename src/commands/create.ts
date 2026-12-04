import { isBuildActive, processAlive, recordBuild } from "../application/buildStatus.ts";
import { createProject, type CreateDeps, type CreateResult } from "../application/createProject.ts";
import type { PhaseRunResult } from "../application/phaseRunner.ts";
import type { BuildStatusStore } from "../application/ports.ts";
import type { CommandResult } from "./plan.ts";

export const CREATE_USAGE = "factory create <plan id> --name <name> --parent <dir> --owner <github owner> [--run-phases] [--dry-run] [--json]";

export interface CreateArgs {
  id?: string;
  name?: string;
  parent?: string;
  owner?: string;
  dryRun: boolean;
  json: boolean;
  /** Build the phases of the new project right after a successful, registered creation. */
  runPhases: boolean;
}

export interface CreateCommandDeps extends CreateDeps {
  /** Where the build progress goes (`build.json` in the plan folder); only used with --run-phases. */
  build?: BuildStatusStore;
  /** Runs the phases of the new project: the same use case as `factory phases run --project <name>`. */
  runPhases?(project: { planId: string; name: string; dir: string }): Promise<PhaseRunResult>;
}

const fail = (message: string): CommandResult => ({ code: 1, output: message, stderr: true });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function phaseLines(result: PhaseRunResult, name: string): string[] {
  const lines = result.state.phases.map((p) => {
    const detail = [p.prUrl, p.risk ? `risk ${p.risk}` : undefined, p.reason].filter(Boolean).join("  ");
    return `${p.id}  ${p.status}${detail ? `  ${detail}` : ""}`;
  });
  if (result.status === "done") return [...lines, "", "All phases are done."];
  const waiting = result.state.phases.find((p) => p.status === "waiting-human");
  if (!waiting) return [...lines, "", `Continue with: factory phases run --project ${name}`];
  return [...lines, "", `Stopped at phase ${waiting.id}: a human decides. Merge or close its PR, then run:`, `factory phases resolve --project ${name} --phase ${waiting.id} --decision merged|retry|skip`];
}

/** `factory create`: turns an approved plan into a new project (folder, scaffold, git, registry, private repo), and with --run-phases builds its phases. */
export async function createCommand(args: CreateArgs, deps: CreateCommandDeps): Promise<CommandResult> {
  if (!args.id) return fail(`create needs a plan id. List them with: factory plan list\n\n${CREATE_USAGE}`);
  if (!args.name) return fail(`create needs --name <name>.\n\n${CREATE_USAGE}`);
  if (!args.parent) return fail(`create needs --parent <dir>: the folder that will hold the new project.\n\n${CREATE_USAGE}`);
  if (args.runPhases && args.dryRun) return fail("--run-phases cannot be used with --dry-run: a dry run creates no GitHub repository, so there is nothing to open pull requests on. Nothing was written.");
  const planId = args.id;
  const name = args.name;
  // Another live process owns the plan's build record: never overwrite it. The panel's own start record has no pid yet, and a record of this process is ours.
  const active = deps.build ? await deps.build.load(planId).catch(() => undefined) : undefined;
  if (active?.pid !== undefined && active.pid !== process.pid && isBuildActive(active, { isAlive: processAlive })) {
    return fail(`A build of plan ${planId} is already running (process ${active.pid}). Wait for it to finish, or stop that process, before running create again. Nothing was written.`);
  }
  const record = (patch: Parameters<typeof recordBuild>[2]) => (args.runPhases && deps.build ? recordBuild(deps.build, planId, patch).catch(() => undefined) : Promise.resolve(undefined));
  let result: CreateResult | undefined;
  try {
    await record({ status: "starting", project: name, pid: process.pid });
    await record({ status: "creating" });
    result = await createProject({ planId, name, parentDir: args.parent, owner: args.owner, dryRun: args.dryRun }, deps);
    const lines = [`Created ${result.dir} (${result.files.length} files, 1 commit).`];
    if (!result.registered) lines.push("Not registered: this stack has no template yet, so there is no .factory/project.json.");
    lines.push(result.repoUrl ? `Private repository: ${result.repoUrl}` : args.dryRun ? "Dry run: no GitHub repository was created." : "");
    if (!args.runPhases) {
      if (args.json) return { code: 0, output: JSON.stringify(result, null, 2), stderr: false };
      return { code: 0, output: lines.filter(Boolean).join("\n"), stderr: false };
    }
    if (!result.registered) {
      const error = `The project was created in ${result.dir} but is not registered (its stack has no template), so the factory cannot build its phases.`;
      await record({ status: "failed", dir: result.dir, repoUrl: result.repoUrl, error });
      return fail(error);
    }
    if (!deps.runPhases) throw new Error("--run-phases is not wired in this runtime.");
    await record({ status: "building-phases", project: name, dir: result.dir, repoUrl: result.repoUrl });
    const phases = await deps.runPhases({ planId, name, dir: result.dir });
    // A superseded run's phase was decided from the panel meanwhile; the run that decision started owns the record.
    if (!phases.superseded) await record({ status: phases.status === "done" ? "done" : phases.status === "waiting-human" ? "waiting-human" : "failed", error: phases.status === "pending" ? "The phases did not finish." : undefined });
    const code = phases.status === "waiting-human" ? 1 : 0;
    if (args.json) return { code, output: JSON.stringify({ ...result, phases }, null, 2), stderr: false };
    return { code, output: [...lines.filter(Boolean), "", ...phaseLines(phases, name)].join("\n"), stderr: false };
  } catch (error) {
    await record({ status: "failed", dir: result?.dir, repoUrl: result?.repoUrl, error: errorText(error) });
    return fail(errorText(error));
  }
}
