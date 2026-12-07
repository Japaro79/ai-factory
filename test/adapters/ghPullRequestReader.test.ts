import { describe, expect, it } from "vitest";
import { GhPullRequestReader, MAX_DIFF_CHARS } from "../../src/adapters/ghPullRequestReader.ts";
import type { ProcessResult } from "../../src/adapters/commandRunner.ts";

const URL = "https://github.com/acme/app/pull/1";
const view = {
  url: URL,
  title: "Phase p1: Base",
  state: "OPEN",
  body: "What it does",
  headRefOid: "abc1234",
  additions: 12,
  deletions: 3,
  files: [
    { path: "src/main.ts", additions: 10, deletions: 3 },
    { path: "package.json", additions: 2, deletions: 0 },
  ],
};

/** A fake `gh` that answers `pr view` and `pr diff`, and records every call. */
function fakeGh(diff: string, fail?: { on: "view" | "diff"; code: number }) {
  const calls: string[][] = [];
  const run = async (command: string, args: string[]): Promise<ProcessResult> => {
    calls.push([command, ...args]);
    const which = args[1] as "view" | "diff";
    if (fail?.on === which) return { code: fail.code, stdout: "", stderr: "not found" };
    return { code: 0, stdout: which === "view" ? JSON.stringify(view) : diff, stderr: "" };
  };
  return { run, calls };
}

describe("GhPullRequestReader", () => {
  it("reads the title, state, body, head commit, files and diff of a pull request through gh", async () => {
    const gh = fakeGh("diff --git a/src/main.ts b/src/main.ts\n+new line\n");
    const pr = await new GhPullRequestReader(gh.run).read(URL);
    expect(pr).toEqual({
      url: URL,
      title: "Phase p1: Base",
      state: "OPEN",
      body: "What it does",
      headSha: "abc1234",
      additions: 12,
      deletions: 3,
      files: view.files,
      diff: "diff --git a/src/main.ts b/src/main.ts\n+new line\n",
      diffTruncated: false,
    });
    expect(gh.calls).toEqual([
      ["gh", "pr", "view", URL, "--json", "url,title,state,body,headRefOid,additions,deletions,files"],
      ["gh", "pr", "diff", URL],
    ]);
  });

  it("cuts a long diff at a fixed size and says so", async () => {
    const pr = await new GhPullRequestReader(fakeGh("x".repeat(MAX_DIFF_CHARS + 10)).run).read(URL);
    expect(pr.diff).toHaveLength(MAX_DIFF_CHARS);
    expect(pr.diffTruncated).toBe(true);
  });

  it("refuses a pull request link that is not a GitHub pull request, without calling gh", async () => {
    const gh = fakeGh("");
    await expect(new GhPullRequestReader(gh.run).read("--repo=evil")).rejects.toThrow('"--repo=evil" is not a GitHub pull request link.');
    expect(gh.calls).toEqual([]);
  });

  it("refuses a link with anything after or around it, so no stored value can reach gh as an option", async () => {
    const gh = fakeGh("");
    for (const bad of [`${URL}\n`, `${URL} --web`, `${URL}%PATH%`, `${URL}"&calc`, "https://github.com.evil.com/a/b/pull/1", "http://github.com/acme/app/pull/1"]) {
      await expect(new GhPullRequestReader(gh.run).read(bad)).rejects.toThrow("is not a GitHub pull request link.");
    }
    expect(gh.calls).toEqual([]);
  });

  it("keeps a diff of exactly the limit whole", async () => {
    const pr = await new GhPullRequestReader(fakeGh("x".repeat(MAX_DIFF_CHARS)).run).read(URL);
    expect([pr.diff.length, pr.diffTruncated]).toEqual([MAX_DIFF_CHARS, false]);
  });

  it("reports a failing gh call with its message", async () => {
    await expect(new GhPullRequestReader(fakeGh("", { on: "view", code: 1 }).run).read(URL)).rejects.toThrow("gh pr view failed (1): not found");
    await expect(new GhPullRequestReader(fakeGh("", { on: "diff", code: 1 }).run).read(URL)).rejects.toThrow("gh pr diff failed (1): not found");
  });
});
