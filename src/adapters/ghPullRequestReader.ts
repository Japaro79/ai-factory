import type { PullRequestReader, PullRequestView } from "../application/ports.ts";
import { runProcess, type ProcessRunner } from "./commandRunner.ts";

const TIMEOUT_MS = 60_000;
/** The panel shows at most this much of a diff; the rest is cut and the view says so. */
export const MAX_DIFF_CHARS = 200_000;
/** Only a GitHub pull request link reaches `gh`, so a stored value can never be read as an option. */
const PR_LINK = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;

interface GhView {
  url: string;
  title: string;
  state: string;
  body: string;
  headRefOid: string;
  additions: number;
  deletions: number;
  files: { path: string; additions: number; deletions: number }[];
}

/** Reads a pull request through the local `gh` CLI, for the owner to review it in the panel. Read-only. */
export class GhPullRequestReader implements PullRequestReader {
  constructor(private readonly run: ProcessRunner = runProcess) {}

  async read(prUrl: string): Promise<PullRequestView> {
    if (!PR_LINK.test(prUrl)) throw new Error(`${JSON.stringify(prUrl)} is not a GitHub pull request link.`);
    const view = JSON.parse(await this.gh(["pr", "view", prUrl, "--json", "url,title,state,body,headRefOid,additions,deletions,files"])) as GhView;
    const diff = await this.gh(["pr", "diff", prUrl]);
    return {
      url: view.url,
      title: view.title,
      state: view.state,
      body: view.body,
      headSha: view.headRefOid,
      additions: view.additions,
      deletions: view.deletions,
      files: (view.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
      diff: diff.slice(0, MAX_DIFF_CHARS),
      diffTruncated: diff.length > MAX_DIFF_CHARS,
    };
  }

  private async gh(args: string[]): Promise<string> {
    const r = await this.run("gh", args, { timeoutMs: TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  }
}
