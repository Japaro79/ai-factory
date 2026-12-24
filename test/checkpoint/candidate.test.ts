import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffTrees, freezeCandidate } from "../../src/checkpoint/candidate.ts";
import { CheckStore } from "../../src/checkpoint/store.ts";

let repo: string;
let home: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "factory-check-"));
  home = await mkdtemp(join(tmpdir(), "factory-check-home-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "core.autocrlf", "false");
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe("freezeCandidate", () => {
  it("freezes uncommitted changes, untracked files included, without touching the index", async () => {
    await writeFile(join(repo, "a.ts"), "export const a = 2;\nexport const b = 3;\n");
    await writeFile(join(repo, "new.ts"), 'import { exec } from "node:child_process";\n');
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path).sort()).toEqual(["a.ts", "new.ts"]);
    expect(c.changes.find((x) => x.path === "a.ts")).toMatchObject({ additions: 2, deletions: 1, addedLines: ["export const a = 2;", "export const b = 3;"] });
    expect(c.patch).toContain("+export const b = 3;");
    expect(git("status", "--porcelain")).toContain("?? new.ts"); // the real index is untouched
    expect(c.identity).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives the same identity to the same content and a new one when anything changes", async () => {
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const first = await freezeCandidate(repo);
    expect((await freezeCandidate(repo)).identity).toBe(first.identity);
    await writeFile(join(repo, "a.ts"), "export const a = 3;\n");
    expect((await freezeCandidate(repo)).identity).not.toBe(first.identity);
  });

  it("freezes a committed range from a base ref, ignoring uncommitted edits", async () => {
    const base = git("rev-parse", "HEAD");
    await writeFile(join(repo, "b.ts"), "export const b = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "b");
    await writeFile(join(repo, "dirty.ts"), "x\n");
    const c = await freezeCandidate(repo, { baseRef: base, committedOnly: true });
    expect(c.changes.map((x) => x.path)).toEqual(["b.ts"]);
    expect(c.baseTree).toBe(git("rev-parse", `${base}^{tree}`));
  });

  it("reports an executable bit change", async () => {
    if (process.platform === "win32") git("update-index", "--chmod=+x", "a.ts");
    else await chmod(join(repo, "a.ts"), 0o755);
    const c = await freezeCandidate(repo);
    expect(c.changes[0]).toMatchObject({ path: "a.ts", oldMode: "100644", newMode: "100755" });
  });

  it("says when there is nothing to review", async () => {
    expect((await freezeCandidate(repo)).changes).toEqual([]);
  });
});

describe("CheckStore", () => {
  it("seals an identity once and finds it again from another instance", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    expect(await store.isSealed("abc")).toBe(false);
    await store.seal({ identity: "abc", lenses: ["security"], outcome: "approved", advisories: [] });
    expect(await new CheckStore(repo, join(home, "check.json")).isSealed("abc")).toBe(true);
  });

  it("is on by default, and an explicit off wins, globally or for one repository", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    expect(await store.mode()).toEqual({ on: true, decidedBy: "default" });
    await store.setMode("off", "repo");
    expect(await store.mode()).toEqual({ on: false, decidedBy: "repo" });
    await store.setMode("on", "repo");
    await store.setMode("off", "global");
    expect(await store.mode()).toEqual({ on: false, decidedBy: "global" });
  });

  it("keeps its records inside .git, so they are never committed", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await store.seal({ identity: "abc", lenses: [], outcome: "approved", advisories: [] });
    expect(git("status", "--porcelain")).toBe("");
  });
});

describe("freezeCandidate edge cases", () => {
  it("never takes an added line that starts with ++ for a file header", async () => {
    await writeFile(join(repo, "a.ts"), "export const a = 1;\n++counter;\n+++ b/fake.ts\n");
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path)).toEqual(["a.ts"]);
    expect(c.changes[0]!.addedLines).toEqual(["++counter;", "+++ b/fake.ts"]);
  });

  it("withholds the content of sensitive files from reviewers but still assesses their path", async () => {
    await writeFile(join(repo, ".env"), "API_TOKEN=super-secret-value\n");
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path)).toContain(".env");
    expect(c.patch).not.toContain("super-secret-value");
    expect(c.patch).toContain("content withheld from reviewers");
  });

  it("refuses a committed-only review without a base ref instead of reviewing nothing", async () => {
    await expect(freezeCandidate(repo, { committedOnly: true })).rejects.toThrow(/base-ref/);
  });

  it("freezes a same-size edit made in the same timestamp tick as the index (racy git index)", async () => {
    // Stat checks reduced to mtime and size, as some setups do, so only git's racy-index rule can catch the edit.
    git("config", "core.trustctime", "false");
    git("config", "core.checkStat", "minimal");
    const tick = new Date("2020-01-01T00:00:00Z");
    const file = join(repo, "a.ts");
    await utimes(file, tick, tick);
    git("update-index", "--refresh");
    const gitIndex = join(repo, ".git", "index");
    await utimes(gitIndex, tick, tick); // the index was written in the same tick as the file
    await writeFile(file, "export const a = 9;\n"); // same size, same mtime: only a content check can see it
    await utimes(file, tick, tick);
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path)).toEqual(["a.ts"]);
    expect(c.patch).toContain("+export const a = 9;");
    expect((await stat(gitIndex)).mtime.getTime()).toBe(tick.getTime()); // the real index is untouched
  });

  it("starts from an empty index when .git/index is missing, and does not create it", async () => {
    await rm(join(repo, ".git", "index"));
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    await writeFile(join(repo, "n.ts"), "x\n");
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path).sort()).toEqual(["a.ts", "n.ts"]);
    await expect(stat(join(repo, ".git", "index"))).rejects.toThrow();
  });

  it("reports a new executable file as a mode change", async () => {
    await writeFile(join(repo, "run"), "#!/bin/sh\necho hi\n");
    git("add", "run");
    git("update-index", "--chmod=+x", "run");
    git("commit", "-q", "-m", "exe");
    const c = await freezeCandidate(repo, { baseRef: "HEAD~1", committedOnly: true });
    expect(c.changes[0]).toMatchObject({ path: "run", oldMode: "000000", newMode: "100755" });
  });
});

/** About 40 MB of random bytes: dumped as text, git's output for it passes the 64 MB limit. Generated once. */
let noise: Buffer | undefined;
const largeBinary = () => (noise ??= randomBytes(40 * 1024 * 1024));
/** A small binary file whose content would be recognizable in a patch. */
const image = (marker: string) => Buffer.from(`\x89PNG\0\0${marker}\n`, "latin1");

describe("freezeCandidate with images", () => {
  it("assesses a large image, keeping it in the changes and out of the patch", async () => {
    await writeFile(join(repo, "big.png"), largeBinary());
    const c = await freezeCandidate(repo);
    expect(c.changes).toEqual([{ path: "big.png", additions: 0, deletions: 0, addedLines: [], binary: true }]);
    expect(c.patch).toContain("diff --git a/big.png b/big.png");
    expect(c.patch).toContain("Binary files /dev/null and b/big.png differ");
    expect(c.patch.length).toBeLessThan(1000);
  });

  it("leaves out the bytes of nested and uppercase image names, next to the text changes", async () => {
    const names = ["root.png", "assets/deep/Photo.JPG", "assets/b.jpeg", "c.Gif", "assets/d.WEBP"];
    await mkdir(join(repo, "assets", "deep"), { recursive: true });
    for (const name of names) await writeFile(join(repo, name), image("IMAGE-BYTES"));
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const c = await freezeCandidate(repo);
    expect(c.changes.map((x) => x.path).sort()).toEqual([...names, "a.ts"].sort());
    for (const name of names) {
      expect(c.changes.find((x) => x.path === name)).toMatchObject({ binary: true });
      expect(c.patch).toContain(`Binary files /dev/null and b/${name} differ`);
      expect(c.patch.split(`diff --git a/${name} `)).toHaveLength(2);
    }
    expect(c.patch).not.toContain("IMAGE-BYTES");
    expect(c.patch).toContain("+export const a = 2;");
  });

  it("still shows a text file that is only named like an image, unless it is sensitive", async () => {
    await mkdir(join(repo, "secrets"));
    await writeFile(join(repo, "fake.png"), "not really an image\n");
    await writeFile(join(repo, "secrets", "token.png"), "super-secret-value\n");
    const c = await freezeCandidate(repo);
    expect(c.patch).toContain("+not really an image");
    expect(c.changes.find((x) => x.path === "fake.png")).toMatchObject({ additions: 1, addedLines: ["not really an image"] });
    expect(c.patch).not.toContain("super-secret-value");
    expect(c.patch).toContain("content withheld from reviewers");
  });

  it("still shows in full a source file that .gitattributes marks as binary", async () => {
    await writeFile(join(repo, ".gitattributes"), "gen.ts binary\na.ts -diff\n");
    await writeFile(join(repo, "gen.ts"), "export const gen = 1;\n");
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const c = await freezeCandidate(repo);
    expect(c.patch).toContain("+export const gen = 1;");
    expect(c.patch).toContain("+export const a = 2;");
  });
});

describe("diffTrees with images", () => {
  it("lists a changed image without putting its bytes in the patch", async () => {
    const from = (await freezeCandidate(repo)).candidateTree;
    await writeFile(join(repo, "big.png"), largeBinary());
    await writeFile(join(repo, "small.PNG"), image("IMAGE-BYTES"));
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const to = (await freezeCandidate(repo)).candidateTree;
    const d = await diffTrees(repo, from, to);
    expect(d.paths.sort()).toEqual(["a.ts", "big.png", "small.PNG"]);
    expect(d.lines).toBe(2);
    expect(d.patch).toContain("+export const a = 2;");
    expect(d.patch).toContain("Binary files /dev/null and b/big.png differ");
    expect(d.patch).toContain("Binary files /dev/null and b/small.PNG differ");
    expect(d.patch).not.toContain("IMAGE-BYTES");
  });
});

describe("freezeCandidate pathspecs", () => {
  it("still shows the change when literal pathspecs are inherited from the environment", async () => {
    const from = (await freezeCandidate(repo)).candidateTree;
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    await writeFile(join(repo, "i.png"), image("IMAGE-BYTES"));
    const previous = process.env.GIT_LITERAL_PATHSPECS;
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      const c = await freezeCandidate(repo);
      const d = await diffTrees(repo, from, c.candidateTree);
      expect(c.changes.find((x) => x.path === "a.ts")!.addedLines).toEqual(["export const a = 2;"]);
      for (const patch of [c.patch, d.patch]) {
        expect(patch).toContain("+export const a = 2;");
        expect(patch).toContain("Binary files /dev/null and b/i.png differ");
        expect(patch).not.toContain("IMAGE-BYTES");
      }
    } finally {
      if (previous === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = previous;
    }
  });

  it("shows a file inside a folder named like an image, once", async () => {
    await mkdir(join(repo, "app", "og.png"), { recursive: true });
    await writeFile(join(repo, ".gitattributes"), "*.ts binary\n");
    await writeFile(join(repo, "app", "og.png", "route.ts"), "export const route = 1;\n");
    const c = await freezeCandidate(repo);
    expect(c.patch).toContain("+export const route = 1;");
    expect(c.patch.split("diff --git a/app/og.png/route.ts ")).toHaveLength(2);
  });
});
