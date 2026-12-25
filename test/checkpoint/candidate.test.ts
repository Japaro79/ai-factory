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
const PNG_SIGNATURE = Buffer.from("\x89PNG\r\n\x1a\n\0", "latin1");
const largeBinary = () => (noise ??= Buffer.concat([PNG_SIGNATURE, randomBytes(40 * 1024 * 1024)]));
/** A small binary file whose content would be recognizable in a patch. */
const image = (marker: string) => Buffer.concat([PNG_SIGNATURE, Buffer.from(`${marker}\n`, "latin1")]);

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

/** Text that git hides as binary because of its NUL byte. */
const hidden = (marker: string) => `\0\n${marker}\n`;
const count = (text: string, part: string) => text.split(part).length - 1;
/** Every file under the repository, staged and frozen, then the change from the previous commit. */
const commit = () => {
  git("add", "-A");
  git("commit", "-q", "-m", "next");
};

describe("real images in a format other than their extension", () => {
  it.each([
    ["AVIF", Buffer.from("0000001c667479706176696600000000", "hex")],
    ["HEIC", Buffer.from("0000001c667479706865696300000000", "hex")],
    ["BMP", Buffer.from("424d36100e000000000036000000", "hex")],
    ["TIFF", Buffer.from("49492a0008000000", "hex")],
  ])("keeps the bytes of a real %s out of the diff", async (_, signature) => {
    await writeFile(join(repo, "photo.jpg"), Buffer.concat([signature, Buffer.from("\nimage-bytes\n")]));
    git("add", ".");
    git("commit", "-q", "-m", "photo");
    const { patch } = await freezeCandidate(repo, { baseRef: "HEAD~1", committedOnly: true });
    expect(patch).toContain("b/photo.jpg differ");
    expect(patch).not.toContain("image-bytes");
  });

  it("still shows code that only starts with the letters BM", async () => {
    await writeFile(join(repo, "photo.png"), "BMI = weight\0\n");
    git("add", ".");
    git("commit", "-q", "-m", "code");
    expect((await freezeCandidate(repo, { baseRef: "HEAD~1", committedOnly: true })).patch).toContain("+BMI = weight");
  });
});
/** A tree built straight from blobs, for names the file system cannot hold. */
const tree = async (entries: [string | Buffer, string][]) => {
  let input = Buffer.alloc(0);
  for (const [content, name] of entries) {
    await writeFile(join(home, "blob"), content);
    const id = git("hash-object", "-w", join(home, "blob"));
    input = Buffer.concat([input, Buffer.from(`100644 blob ${id}\t${name}\0`, "latin1")]);
  }
  return execFileSync("git", ["mktree", "-z", "--missing"], { cwd: repo, input, encoding: "utf8" }).trim();
};

describe("files disguised as images", () => {
  const NOT_SHOWN = "(content not shown: named like an image, is not one, and is over the size limit for showing such files)\n";
  const put = async (name: string, content: string | Buffer) => {
    await mkdir(join(repo, name, ".."), { recursive: true });
    await writeFile(join(repo, name), content);
  };
  /** The frozen change and both reviewer patches (review and correction). */
  const review = async () => {
    const c = await freezeCandidate(repo);
    const d = await diffTrees(repo, c.baseTree, c.candidateTree);
    return { c, patches: [c.patch, d.patch] };
  };
  const shown = (patch: string, name: string, line: string) => {
    expect(patch).toContain(`+${line}\n`);
    expect(count(patch, `diff --git a/${name} b/${name}\n`)).toBe(1);
    expect(patch).not.toContain(`b/${name} differ`);
  };

  it("shows a text file hidden by a NUL byte, once, keeping it binary in the changes", async () => {
    await put("x.png", hidden("evil()"));
    const { c, patches } = await review();
    for (const patch of patches) shown(patch, "x.png", "evil()");
    expect(c.changes).toEqual([{ path: "x.png", additions: 0, deletions: 0, addedLines: ["\0", "evil()"], binary: true }]);
  });

  it("shows a text file that .gitattributes marks as a binary image, a GIF polyglot included", async () => {
    await put(".gitattributes", "*.png binary\n*.gif binary\n");
    await put("x.png", "evil()\n");
    await put("p.gif", "GIF89a=1;evil()\n");
    const { c, patches } = await review();
    for (const patch of patches) {
      shown(patch, "x.png", "evil()");
      shown(patch, "p.gif", "GIF89a=1;evil()");
    }
    expect(c.changes.find((x) => x.path === "p.gif")!.addedLines).toEqual(["GIF89a=1;evil()"]);
  });

  it("keeps a real image of any supported format hidden, whatever its extension", async () => {
    await put("photo.png", Buffer.from("\xff\xd8\xff\xe0\0\0JPEG-BYTES\n", "latin1"));
    const { c, patches } = await review();
    for (const patch of patches) {
      expect(patch).toContain("Binary files /dev/null and b/photo.png differ");
      expect(patch).not.toContain("JPEG-BYTES");
    }
    expect(c.changes[0]!.addedLines).toEqual([]);
  });

  it("shows only the disguised side of a change from or to a real image", async () => {
    await put("was-real.png", image("OLD-PIXELS"));
    await put("was-fake.png", hidden("old-code()"));
    commit();
    await put("was-real.png", hidden("new-code()"));
    await put("was-fake.png", image("NEW-PIXELS"));
    const { c, patches } = await review();
    for (const patch of patches) {
      shown(patch, "was-real.png", "new-code()");
      expect(patch).toContain("-old-code()\n");
      expect(count(patch, "diff --git a/was-fake.png ")).toBe(1);
      expect(patch).not.toContain("b/was-fake.png differ");
      expect(patch).toContain("(the old content is a real image, not shown)\n--- /dev/null\n+++ b/was-real.png\n");
      expect(patch).toContain("(the new content is a real image, not shown)\n--- a/was-fake.png\n+++ /dev/null\n");
      expect(patch).not.toContain("PIXELS");
    }
    expect(c.changes.map((x) => x.addedLines)).toEqual([[], ["\0", "new-code()"]]);
  });

  it("keeps a real image that replaces an empty file, or is emptied, out of the diff", async () => {
    await put("filled.png", "");
    await put("emptied.png", image("OLD-PIXELS"));
    commit();
    await put("filled.png", image("NEW-PIXELS"));
    await put("emptied.png", "");
    const { patches } = await review();
    for (const patch of patches) {
      expect(count(patch, "diff --git a/filled.png ")).toBe(1);
      expect(count(patch, "diff --git a/emptied.png ")).toBe(1);
      expect(count(patch, "content is a real image, not shown)\n")).toBe(2);
      expect(patch).not.toContain("PIXELS");
    }
  });

  it("does not count the real image side against the size limit", async () => {
    await put("x.png", Buffer.concat([image("OLD-PIXELS"), Buffer.alloc(2 * 1024 * 1024, "a")]));
    commit();
    await put("x.png", hidden("new-code()"));
    const { patches } = await review();
    for (const patch of patches) {
      shown(patch, "x.png", "new-code()");
      expect(patch.length).toBeLessThan(2000);
    }
  });

  it("shows disguised code that replaces a symbolic link whose target imitates a real image", async () => {
    await writeFile(join(home, "target"), image("LINK-PIXELS"));
    const id = git("hash-object", "-w", join(home, "target"));
    git("update-index", "--add", "--cacheinfo", `120000,${id},x.png`);
    git("commit", "-q", "-m", "link");
    await writeFile(join(home, "code"), hidden("evil()"));
    git("update-index", "--cacheinfo", `100644,${git("hash-object", "-w", join(home, "code"))},x.png`);
    const c = await freezeCandidate(repo, { staged: true });
    expect(c.patch).toContain("+evil()\n");
    expect(c.patch).toContain("deleted file mode 120000");
    expect(c.patch).not.toContain("LINK-PIXELS");
    expect(count(c.patch, "diff --git a/x.png ")).toBe(2);
  });

  it("shows a real image that turns into a symbolic link, both halves, with nothing lost", async () => {
    await put("x.png", image("OLD-PIXELS"));
    commit();
    await writeFile(join(home, "target"), "elsewhere/evil");
    const id = git("hash-object", "-w", join(home, "target"));
    git("update-index", "--cacheinfo", `120000,${id},x.png`);
    const c = await freezeCandidate(repo, { staged: true });
    expect(c.patch).toContain("deleted file mode 100644");
    expect(c.patch).toContain("new file mode 120000");
    expect(c.patch).toContain("+elsewhere/evil");
    expect(c.patch).not.toContain("OLD-PIXELS");
    expect(count(c.patch, "diff --git a/x.png ")).toBe(2);
  });

  it("does not dump a disguised file over 1 MiB, and says why", async () => {
    await put("big.png", `\0BIG-MARKER\n${"a".repeat(1024 * 1024)}`);
    await put("real.png", image("PIXELS"));
    const { patches } = await review();
    for (const patch of patches) {
      expect(patch).toContain(
        `Binary files /dev/null and b/big.png differ\n${NOT_SHOWN}`,
      );
      expect(patch).not.toContain("BIG-MARKER");
      expect(count(patch, "content not shown")).toBe(1);
      expect(count(patch, "diff --git a/big.png ")).toBe(1);
      expect(patch.length).toBeLessThan(2000);
    }
  });

  it("counts the old and new blobs together against the 1 MiB limit", async () => {
    await put("x.png", `\0OLD-MARKER\n${"a".repeat(600 * 1024)}`);
    commit();
    await put("x.png", `\0NEW-MARKER\n${"b".repeat(600 * 1024)}`);
    const { patches } = await review();
    for (const patch of patches) {
      expect(patch).toContain(NOT_SHOWN);
      expect(patch).not.toContain("NEW-MARKER");
    }
  });

  it("never reveals a disguised file on a sensitive path, next to a real image and a sensitive file", async () => {
    const secret = ["do", "not", "show"].join("-");
    await put("secrets/x.png", hidden(secret));
    await put("key.pem", `${secret}-pem\n`);
    await put("real.png", image("PIXELS"));
    await put("fake.png", hidden("visible()"));
    const { c, patches } = await review();
    for (const patch of patches) {
      expect(patch).toContain("Binary files /dev/null and b/secrets/x.png differ");
      expect(patch).toContain("Binary files /dev/null and b/real.png differ");
      expect(patch).not.toContain("PIXELS");
      expect(patch).not.toContain(`+${secret}\n`);
      shown(patch, "fake.png", "visible()");
    }
    expect(c.patch).not.toContain(secret);
    expect(c.patch).toContain("content withheld from reviewers");
  });

  it("selects exactly the disguised path: brackets in folder names, non-ASCII names, many files", async () => {
    await put("app/[slug]/og.png", hidden("slug()"));
    await put("app/s/og.png", image("DECOY-PIXELS"));
    await put("\u00f1 and space.png", hidden("accent()"));
    const many = Array.from({ length: 200 }, (_, i) => `many/${"n".repeat(90)}${i}.png`);
    for (const [i, name] of many.entries()) await put(name, hidden(`file${i}()`));
    const { patches } = await review();
    for (const patch of patches) {
      shown(patch, "app/[slug]/og.png", "slug()");
      expect(patch).toContain("+accent()\n");
      expect(patch).toContain("Binary files /dev/null and b/app/s/og.png differ");
      expect(patch).not.toContain("DECOY-PIXELS");
      for (const i of [0, 99, 199]) shown(patch, many[i]!, `file${i}()`);
    }
  });

  it("replaces a folder named like an image with a disguised file, showing each once", async () => {
    await put("x.png/route.ts", "export const route = 1;\n");
    commit();
    await rm(join(repo, "x.png"), { recursive: true });
    await put("x.png", hidden("evil()"));
    const { patches } = await review();
    for (const patch of patches) {
      shown(patch, "x.png", "evil()");
      expect(count(patch, "diff --git a/x.png/route.ts ")).toBe(1);
    }
  });

  const NOT_UTF8 = "(content not checked: the file name is not valid UTF-8)\n";

  it("never shows a file whose name is not UTF-8, and says it was not checked", { timeout: 10_000 }, async () => {
    const from = await tree([]);
    const to = await tree([
      [image("DECOY-PIXELS"), `${"a".repeat(120)}.png`],
      [hidden("raw-name()"), `${"\xffa".repeat(7)}b.png`],
      // Two names that print the same.
      [image("TWIN-PIXELS"), "n\xfe.png"],
      [hidden("twin()"), "n\xff.png"],
    ]);
    const { patch } = await diffTrees(repo, from, to);
    expect(count(patch, `differ\n${NOT_UTF8}`)).toBe(3);
    expect(count(patch, "differ\n")).toBe(4);
    expect(patch).not.toMatch(/raw-name|twin\(\)|PIXELS/);
  });

  it("shows at most 8 MiB of disguised files in one patch, in git's order", { timeout: 60_000 }, async () => {
    for (let i = 10; i < 80; i++) await put(`f${i}.jpg`, randomBytes(700 * 1024));
    await put("z.jpg", hidden("small()"));
    const c = await freezeCandidate(repo);
    // Eleven 700 KiB files fit; the small one after them still does.
    expect(count(c.patch, `differ\n${NOT_SHOWN}`)).toBe(59);
    expect(c.patch).toContain(`Binary files /dev/null and b/f21.jpg differ\n${NOT_SHOWN}`);
    expect(c.patch).not.toContain("b/f20.jpg differ");
    shown(c.patch, "z.jpg", "small()");
  });

  it("does not let an inherited GIT_ICASE_PATHSPECS dump a real image named alike", async () => {
    const from = await tree([]);
    const to = await tree([
      [image("DECOY-PIXELS"), "X.PNG"],
      [hidden("lower()"), "x.png"],
    ]);
    const previous = process.env.GIT_ICASE_PATHSPECS;
    process.env.GIT_ICASE_PATHSPECS = "1";
    try {
      const { patch } = await diffTrees(repo, from, to);
      expect(patch).toContain("+lower()\n");
      expect(patch).toContain("Binary files /dev/null and b/X.PNG differ");
      expect(patch).not.toContain("DECOY-PIXELS");
    } finally {
      if (previous === undefined) delete process.env.GIT_ICASE_PATHSPECS;
      else process.env.GIT_ICASE_PATHSPECS = previous;
    }
  });

  it("keeps a submodule listed after a disguised file when diff.submodule is log", async () => {
    git("config", "diff.submodule", "log");
    await put("a.png", hidden("evil()"));
    git("add", "a.png");
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},b.png`);
    const c = await freezeCandidate(repo, { staged: true });
    shown(c.patch, "a.png", "evil()");
    expect(c.patch).toContain("diff --git a/b.png b/b.png\n");
    expect(c.patch).toContain("+Subproject commit ");
  });

  it("does not take a diff header inside file content for a file boundary", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line${i}`);
    await put("a.ts", `${lines.join("\n")}\n`);
    commit();
    for (const separator of ["\r", "\u2028", "\u2029"]) {
      const next = [`x${separator}diff --git a/q b/q`, "++ b/secrets/x", ...lines.slice(1, -1), "visible-after"];
      await put("a.ts", `${next.join("\n")}\n`);
      const c = await freezeCandidate(repo);
      expect(c.patch).toContain("+visible-after\n");
      expect(c.patch).not.toContain("content withheld");
      expect(c.changes[0]!.addedLines).toContain("visible-after");
    }
  });
});

describe("sensitive files", () => {
  const WITHHELD = "(content withheld from reviewers: sensitive file)\n";
  const OLD = "old-hidden-value";
  const NEW = "new-hidden-value";
  /** The change between two trees, as a review freezes it and as a correction shows it. */
  const reviewTrees = async (from: string, to: string) => {
    const base = git("commit-tree", from, "-m", "base");
    git("update-ref", "HEAD", git("commit-tree", to, "-p", base, "-m", "next"));
    const c = await freezeCandidate(repo, { baseRef: base, committedOnly: true });
    const d = await diffTrees(repo, from, to);
    return { c, d, patches: [c.patch, d.patch] };
  };

  it.each([
    ["a quote", 'a"b.pem'],
    ["a tab", "a\tb.pem"],
    ["a newline", "a\nb.pem"],
    ["a backslash", "a\\b.pem"],
    ["a control character", "a\x01b.pem"],
    ["a space", "a b.pem"],
    ["a forged hunk", "id_rsa\n@@ -1 +1 @@"],
    ["a backslash before digits", "\\101.pem"],
    ["quotes at both ends", '"q".pem'],
    ["bytes that are not UTF-8", '\xff"q.pem'],
    ["a quote and accented letters", Buffer.from('\u00f1"b.pem').toString("latin1")],
  ])("withholds a file whose name has %s, added, changed or deleted, and still assesses its lines", async (_, name) => {
    const path = Buffer.from(name, "latin1").toString("utf8");
    const [none, old, next] = [await tree([]), await tree([[`${OLD}\n`, name]]), await tree([[`${NEW}\n`, name]])];
    for (const [from, to, added] of [
      [none, old, [OLD]],
      [old, next, [NEW]],
      [old, none, []],
    ] as [string, string, string[]][]) {
      const { c, d, patches } = await reviewTrees(from, to);
      for (const patch of patches) {
        expect(patch).toContain("diff --git ");
        expect(count(patch, WITHHELD)).toBe(1);
        expect(patch).not.toMatch(/hidden-value/);
      }
      expect(c.changes.map((x) => [x.path, x.addedLines])).toEqual([[path, added]]);
      expect(d.paths).toEqual([path]);
    }
  });

  it("still shows an ordinary file whose name git quotes, with its lines assessed", async () => {
    const { c, patches } = await reviewTrees(await tree([]), await tree([["visible()\n", 'a"b.ts']]));
    for (const patch of patches) expect(patch).toContain("+visible()\n");
    expect(c.changes[0]).toMatchObject({ path: 'a"b.ts', addedLines: ["visible()"] });
  });

  it.each([
    ["diff.noprefix", "true"],
    ["diff.mnemonicPrefix", "true"],
    ["diff.srcPrefix", "old/"],
    ["diff.dstPrefix", "new/"],
  ])("withholds a sensitive file and gives the same diff when %s is set", async (key, value) => {
    await writeFile(join(repo, "server.key"), `${NEW}\n`);
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const read = async () => {
      const c = await freezeCandidate(repo);
      return { c, d: await diffTrees(repo, c.baseTree, c.candidateTree) };
    };
    const plain = await read();
    git("config", key, value);
    const configured = await read();
    expect(configured).toEqual(plain);
    for (const patch of [configured.c.patch, configured.d.patch]) {
      expect(patch).toContain("+export const a = 2;\n");
      expect(count(patch, WITHHELD)).toBe(1);
      expect(patch).not.toContain(NEW);
    }
  });

  const COPY = '(content withheld from reviewers: its old or new content is that of a sensitive file, "server.key")\n';
  const KEY: [string, string] = [`${OLD}\n`, "server.key"];
  it.each<[string, [string, string][], [string, string][]]>([
    ["renamed to an ordinary name", [KEY], [[KEY[0], "server.txt"]]],
    ["copied while the original stays", [KEY], [KEY, [KEY[0], "server.txt"]]],
    ["renamed from an ordinary name", [[KEY[0], "server.txt"]], [KEY]],
    ["whose old copy is edited", [KEY, [KEY[0], "server.txt"]], [KEY, [`${OLD}\nmore\n`, "server.txt"]]],
    ["renamed to a name git quotes", [KEY], [[KEY[0], 'server"\t.txt']]],
    ["with a NUL byte, renamed to an image", [[`\0${OLD}\n`, "server.key"]], [[`\0${OLD}\n`, "server.png"]]],
  ])("withholds the exact copy of a sensitive file %s, and names the original", async (_, before, after) => {
    const { patches } = await reviewTrees(await tree([...before, ["one()\n", "a.ts"]]), await tree([...after, ["two()\n", "a.ts"]]));
    for (const patch of patches) {
      expect(count(patch, COPY)).toBe(1);
      expect(patch).toContain("+two()\n");
      expect(patch).not.toMatch(/hidden-value/);
    }
  });

  it("does not take an empty sensitive file for the original of every empty file", async () => {
    const env: [string, string] = ["", ".env"];
    const { patches } = await reviewTrees(await tree([env, ["", "a.ts"]]), await tree([env, ["visible()\n", "a.ts"]]));
    for (const patch of patches) {
      expect(patch).toContain("+visible()\n");
      expect(patch).not.toContain("content withheld");
    }
  });

  it("withholds a sensitive file from a correction, which still counts its lines", async () => {
    await writeFile(join(repo, ".env"), `${OLD}\n`);
    const before = await freezeCandidate(repo);
    await writeFile(join(repo, ".env"), `${NEW}\n`);
    await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
    const after = await freezeCandidate(repo);
    const d = await diffTrees(repo, before.candidateTree, after.candidateTree);
    expect(d.lines).toBe(4);
    expect(d.paths).toEqual([".env", "a.ts"]);
    expect(d.patch).toContain("diff --git a/.env b/.env\n");
    expect(d.patch).toContain("+export const a = 2;\n");
    expect(count(d.patch, WITHHELD)).toBe(1);
    expect(d.patch).not.toMatch(/hidden-value/);
  });
});
