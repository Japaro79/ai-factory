import type { Merger } from "../application/ports.ts";
import { runProcess, type ProcessRunner } from "./commandRunner.ts";

const TIMEOUT_MS = 120_000;

/**
 * Merges a pull request through the `gh` CLI at the reviewed commit: `--match-head-commit` makes GitHub refuse the
 * merge when the PR head moved after the review, instead of landing unreviewed code.
 */
export class GhMerger implements Merger {
  constructor(private readonly run: ProcessRunner = runProcess) {}

  async merge(prUrl: string, headSha: string): Promise<void> {
    if (!/^[0-9a-f]{7,64}$/i.test(headSha)) throw new Error(`${JSON.stringify(headSha)} is not a commit sha, refusing to merge ${prUrl}`);
    await this.gh(["pr", "merge", prUrl, "--merge", "--match-head-commit", headSha]);
  }

  /** Closes a superseded pull request with a comment; without `--delete-branch`, its branch stays. */
  async close(prUrl: string, comment: string): Promise<void> {
    await this.gh(["pr", "close", prUrl, "--comment", comment]);
  }

  private async gh(args: string[]): Promise<string> {
    const r = await this.run("gh", args, { timeoutMs: TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  }
}
