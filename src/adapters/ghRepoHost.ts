import type { RepoHost } from "../application/ports.ts";
import { runProcess, type ProcessRunner } from "./commandRunner.ts";

const TIMEOUT_MS = 120_000;

/** GitHub through the `gh` CLI found on PATH. The repository is always private; there is no way to ask for another kind. */
export class GhRepoHost implements RepoHost {
  constructor(private readonly run: ProcessRunner = runProcess) {}

  async createPrivate(input: { owner?: string; name: string; dir: string }): Promise<{ url: string }> {
    const slug = input.owner ? `${input.owner}/${input.name}` : input.name;
    const result = await this.run("gh", ["repo", "create", slug, "--private", "--source", input.dir, "--push"], { cwd: input.dir, timeoutMs: TIMEOUT_MS });
    if (result.code !== 0) throw new Error(`gh repo create ${slug} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
    const url = result.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https:\/\//.test(l)).pop();
    return { url: url ?? `https://github.com/${slug}` };
  }
}
