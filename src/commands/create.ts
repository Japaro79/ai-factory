import { createProject, type CreateDeps } from "../application/createProject.ts";
import type { CommandResult } from "./plan.ts";

export const CREATE_USAGE = "factory create <plan id> --name <name> --parent <dir> [--owner <github owner>] [--dry-run] [--json]";

export interface CreateArgs {
  id?: string;
  name?: string;
  parent?: string;
  owner?: string;
  dryRun: boolean;
  json: boolean;
}

const fail = (message: string): CommandResult => ({ code: 1, output: message, stderr: true });

/** `factory create`: turns an approved plan into a new project (folder, scaffold, git, registry, private repo). */
export async function createCommand(args: CreateArgs, deps: CreateDeps): Promise<CommandResult> {
  if (!args.id) return fail(`create needs a plan id. List them with: factory plan list\n\n${CREATE_USAGE}`);
  if (!args.name) return fail(`create needs --name <name>.\n\n${CREATE_USAGE}`);
  if (!args.parent) return fail(`create needs --parent <dir>: the folder that will hold the new project.\n\n${CREATE_USAGE}`);
  try {
    const result = await createProject({ planId: args.id, name: args.name, parentDir: args.parent, owner: args.owner, dryRun: args.dryRun }, deps);
    if (args.json) return { code: 0, output: JSON.stringify(result, null, 2), stderr: false };
    const lines = [`Created ${result.dir} (${result.files.length} files, 1 commit).`];
    if (!result.registered) lines.push("Not registered: this stack has no template yet, so there is no .factory/project.json.");
    lines.push(result.repoUrl ? `Private repository: ${result.repoUrl}` : args.dryRun ? "Dry run: no GitHub repository was created." : "");
    return { code: 0, output: lines.filter(Boolean).join("\n"), stderr: false };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
