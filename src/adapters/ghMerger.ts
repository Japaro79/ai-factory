import type { Merger } from "../application/ports.ts";
import { runProcess, type ProcessRunner } from "./commandRunner.ts";

const TIMEOUT_MS = 120_000;

/**
 * Merges a pull request through the `gh` CLI. The head commit is read first and passed to `--match-head-commit`, so
 * a commit pushed after the review makes the merge fail instead of landing unreviewed code.
 */
export class GhMerger implements Merger {
  constructor(private readonly run: ProcessRunner = runProcess) {}

  async merge(prUrl: string): Promise<void> {
    const view = await this.gh(["pr", "view", prUrl, "--json", "headRefOid"]);
    const sha = (JSON.parse(view) as { headRefOid?: unknown }).headRefOid;
    if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(sha)) throw new Error(`gh did not return the head commit of ${prUrl}`);
    await this.gh(["pr", "merge", prUrl, "--merge", "--match-head-commit", sha]);
  }

  private async gh(args: string[]): Promise<string> {
    const r = await this.run("gh", args, { timeoutMs: TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  }
}
