import { join } from "node:path";
import { findVersion } from "../domain/plan.ts";
import { scaffoldFor, validateProjectName } from "../domain/scaffold.ts";
import { loadPlan } from "./planSession.ts";
import type { AuditLog, GitRepo, PlanStore, ProjectCatalog, ProjectConfigBuilder, ProjectFiles, RepoHost } from "./ports.ts";

export interface CreateInput {
  planId: string;
  name: string;
  parentDir: string;
  owner?: string;
  dryRun: boolean;
}

export interface CreateDeps {
  plans: PlanStore;
  files: ProjectFiles;
  git: GitRepo;
  host: RepoHost;
  catalog: ProjectCatalog;
  config: ProjectConfigBuilder;
  audit?: AuditLog;
}

export interface CreateResult {
  dir: string;
  files: string[];
  /** False when the stack has no template, so there is no project.json to register. */
  registered: boolean;
  repoUrl?: string;
}

const PROJECT_JSON = ".factory/project.json";

async function note(deps: CreateDeps, planId: string, step: string, outcome: "ok" | "error", detail?: unknown) {
  try {
    await deps.audit?.record({ taskId: planId, step, outcome, detail });
  } catch {
    // Auditing is best effort.
  }
}

/** GitHub user and organization names: letters, digits and single dashes, at most 39 characters. */
export const OWNER_RULE = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;

/** The owner is required so project.json never points at a repository that does not exist. */
function validateOwner(owner: string | undefined): string {
  if (!owner) throw new Error("--owner <github owner> is required: the project config names its repository as owner/name.");
  if (!OWNER_RULE.test(owner)) throw new Error(`Invalid GitHub owner "${owner}".`);
  return owner;
}

/** Creates the project from an approved plan. Every refusal happens before anything is written. */
export async function createProject(input: CreateInput, deps: CreateDeps): Promise<CreateResult> {
  validateProjectName(input.name);
  const owner = validateOwner(input.owner);
  const record = await loadPlan(deps.plans, input.planId);
  const scaffold = scaffoldFor(record, input.name); // refuses a plan that is not approved
  const dir = join(input.parentDir, input.name);
  if ((await deps.files.exists(dir)) && !(await deps.files.isEmptyDir(dir))) {
    throw new Error(`The folder ${dir} already exists and is not empty; pick another --name or --parent.`);
  }
  const clash = await deps.catalog.find(input.name);
  if (clash) throw new Error(`project name "${input.name}" is already used by ${clash.repoPath}; pass another --name`);

  const written: string[] = [];
  for (const file of scaffold.files) {
    await deps.files.write(dir, file.path, file.content);
    written.push(file.path);
  }
  if (scaffold.configurable) {
    const githubRepo = `${owner}/${input.name}`;
    await deps.files.write(dir, PROJECT_JSON, deps.config.render(dir, githubRepo, findVersion(record, record.approvedVersion!)?.plan.delivery));
    written.push(PROJECT_JSON);
  }
  await deps.git.init(dir, "main");
  await deps.git.commitAll(dir, `chore: scaffold ${input.name} from approved plan v${record.approvedVersion}`);
  if (scaffold.configurable) await deps.catalog.add({ name: input.name, repoPath: dir, configPath: join(dir, PROJECT_JSON) });
  await note(deps, record.id, "project-create", "ok", { dir, template: scaffold.template, dryRun: input.dryRun });

  const result: CreateResult = { dir, files: written, registered: scaffold.configurable };
  if (!input.dryRun) {
    try {
      result.repoUrl = (await deps.host.createPrivate({ owner, name: input.name, dir })).url;
    } catch (error) {
      await note(deps, record.id, "project-repo", "error", String(error));
      throw new Error(`The project was created in ${dir} but the private GitHub repository was not: ${error instanceof Error ? error.message : error}`);
    }
    await note(deps, record.id, "project-repo", "ok", { url: result.repoUrl });
  }
  return result;
}
