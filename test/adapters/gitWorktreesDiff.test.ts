import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeReviewCopy } from "../../src/checkpoint/reviewCopy.ts";
import { GitWorktrees } from "../../src/adapters/gitWorktrees.ts";
import { execOk } from "../../src/adapters/shell.ts";
import type { Workspace } from "../../src/application/ports.ts";

// The real functions, which one test makes fail.
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rm: vi.fn(real.rm) };
});
vi.mock("../../src/checkpoint/reviewCopy.ts", async (original) => {
  const real = await original<typeof import("../../src/checkpoint/reviewCopy.ts")>();
  return { writeReviewCopy: vi.fn(real.writeReviewCopy) };
});

const WITHHELD = "(content withheld from reviewers: sensitive file)";

describe("GitWorktrees.diff withholds sensitive files from the reviewers", () => {
  let repo: string;
  const git = (...args: string[]) => execOk("git", ["-C", repo, ...args]);
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  };
  const commit = async () => {
    await git("add", "-A");
    await git("commit", "-q", "-m", "change");
    return (await git("rev-parse", "HEAD")).trim();
  };
  const diffFrom = (baseRef: string) => new GitWorktrees(repo, "main").diff({ path: repo, branch: "main", baseRef } satisfies Workspace);

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "factory-diff-"));
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "factory@example.test");
    await git("config", "user.name", "factory");
    await git("config", "core.autocrlf", "false");
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  /** Adds, changes and deletes a sensitive file next to an ordinary one, and returns the diff of the three. */
  async function changeEverything() {
    await write("changed.key", "FAKE-OLD\n");
    await write("deleted.key", "FAKE-DELETED\n");
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("server.key", "FAKE-ADDED\n");
    await write("changed.key", "FAKE-NEW\n");
    await rm(join(repo, "deleted.key"));
    await write("notes.txt", "after\n");
    await commit();
    return diffFrom(base);
  }

  function expectOnlyOrdinaryContent({ patch }: { patch: string }) {
    expect(patch).not.toContain("FAKE-");
    expect(patch.split(WITHHELD)).toHaveLength(4);
    for (const name of ["server.key", "changed.key", "deleted.key"]) expect(patch).toContain(name);
    expect(patch).toContain("-before\n+after\n");
  }

  it("keeps the header but not the content of added, changed and deleted ones, and still shows ordinary files", async () => {
    const result = await changeEverything();
    expectOnlyOrdinaryContent(result);
    expect(result.summary.files).toEqual([
      { path: "changed.key", status: "modified", additions: 1, deletions: 1 },
      { path: "deleted.key", status: "deleted", additions: 0, deletions: 1 },
      { path: "notes.txt", status: "modified", additions: 1, deletions: 1 },
      { path: "server.key", status: "added", additions: 1, deletions: 0 },
    ]);
  });

  it.each([
    ["diff.noprefix", "true"],
    ["diff.mnemonicPrefix", "true"],
    ["color.diff", "always"],
  ])("does so whatever the user's %s setting", async (key, value) => {
    await git("config", key, value);
    expectOnlyOrdinaryContent(await changeEverything());
  });

  it("does so for names git quotes", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("contraseña.key", "FAKE-ACCENT\n");
    await write("notes.txt", "after\n");
    await git("add", "-A");
    // Windows cannot hold this name on disk, so it goes straight into the index.
    await write("blob", "FAKE-QUOTE\n");
    const id = (await git("hash-object", "-w", "blob")).trim();
    await rm(join(repo, "blob"));
    await git("-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", `100644,${id},my "server".key`);
    await git("commit", "-q", "-m", "change");

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch.split(WITHHELD)).toHaveLength(3);
    expect(patch).toContain("-before\n+after\n");
  });

  it("does so when an external diff command is configured", async () => {
    await git("config", "diff.external", "echo FAKE-EXTERNAL");
    expectOnlyOrdinaryContent(await changeEverything());
  });

  it("does so when a textconv filter is configured", async () => {
    await write(".gitattributes", "* diff=conv\n");
    await git("config", "diff.conv.textconv", "sed s/^/FAKE-CONV-/");
    expectOnlyOrdinaryContent(await changeEverything());
  });

  it("never inlines the files of a submodule, whatever diff.submodule says", async () => {
    const inner = (...args: string[]) => git("-C", "vendor", "-c", "user.email=factory@example.test", "-c", "user.name=factory", ...args);
    await write("vendor/server.key", "FAKE-OLD\n");
    await inner("init", "-q");
    await inner("add", "-A");
    await inner("commit", "-q", "-m", "one");
    const base = await commit();
    await write("vendor/server.key", "FAKE-NEW\n");
    await inner("commit", "-q", "-a", "-m", "FAKE-SUBJECT");
    await git("config", "diff.submodule", "diff");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain("+Subproject commit ");
  });

  it("is not fooled by content that looks like the header of an ordinary file", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("server.key", "x\ndiff --git a/n.txt b/n.txt\n--- a/n.txt\n+++ b/n.txt\n@@ -1 +1 @@\n FAKE-1\r\u2028diff --git a/n b/n\n++ b/n.txt\nFAKE-2\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch.split(WITHHELD)).toHaveLength(2);
  });

  const copyNote = (original: string) => `(content withheld from reviewers: its old or new content is that of a sensitive file, "${original}")`;

  it("withholds exact copies of sensitive files, renamed or copied, and names the original", async () => {
    await write("server.key", "FAKE-MOVED\n");
    await write("kept.pem", "FAKE-KEPT\n");
    await write("notes.txt", "before\n");
    const base = await commit();
    await rm(join(repo, "server.key"));
    await write("server.txt", "FAKE-MOVED\n");
    await write("copia ñ.txt", "FAKE-KEPT\n");
    await write("notes.txt", "after\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain(copyNote("server.key"));
    expect(patch).toContain(copyNote("kept.pem"));
    expect(patch).toContain("-before\n+after\n");
  });

  it("withholds a copy whose original was only in a commit between the two versions", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("server.key", "FAKE-ROUND-1\n");
    await commit();
    await rm(join(repo, "server.key"));
    await write("server.txt", "FAKE-ROUND-1\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain(copyNote("server.key"));
  });

  it("withholds a copy whose original came in through a merged branch", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await git("checkout", "-q", "-b", "side");
    await write("side.key", "FAKE-SIDE\n");
    await commit();
    await git("checkout", "-q", "main");
    await write("notes.txt", "after\n");
    await commit();
    await git("merge", "-q", "--no-ff", "-m", "merge", "side");
    await rm(join(repo, "side.key"));
    await write("side.txt", "FAKE-SIDE\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain(copyNote("side.key"));
    expect(patch).toContain("-before\n+after\n");
  });

  it("compares with the merge base, not with a base branch that moved on", async () => {
    await write("server.key", "FAKE-MOVED\n");
    await commit();
    await git("checkout", "-q", "-b", "work");
    await rm(join(repo, "server.key"));
    await write("server.txt", "FAKE-MOVED\n");
    await commit();
    await git("checkout", "-q", "main");
    await rm(join(repo, "server.key"));
    await write("later.txt", "later\n");
    await commit();
    await git("checkout", "-q", "work");

    const { patch, summary } = await diffFrom("main");
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain(copyNote("server.key"));
    expect(summary.files.map((file) => file.path)).toEqual(["server.key", "server.txt"]);
  });

  it("has git quote non-ASCII names whatever core.quotePath says, so that none is damaged while it is read", async () => {
    await write("server.key", "FAKE-MOVED\n");
    const base = await commit();
    await git("config", "core.quotePath", "false");
    await write("copia ñ.txt", "FAKE-MOVED\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).toContain('"b/copia \\303\\261.txt"');
    expect(patch).not.toContain("ñ");
    expect(patch).toContain(copyNote("server.key"));
    expect(patch).not.toContain("FAKE-");
  });

  it("works in a repository with a file called HEAD", async () => {
    await write("HEAD", "FAKE-KEPT\n");
    await write("server.key", "FAKE-KEPT\n");
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("notes.txt", "after\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).toContain("-before\n+after\n");
  });

  it("withholds before cutting a long patch, so a large sensitive file hides nothing after it", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("a.key", "FAKE-LONG\n".repeat(30_000));
    await write("notes.txt", "after\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain("-before\n+after\n");
    expect(patch).not.toContain("(patch truncated)");
  });

  it("still cuts a long patch of ordinary files", async () => {
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("notes.txt", "long line\n".repeat(30_000));
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch.endsWith("\n... (patch truncated)")).toBe(true);
    expect(patch.length).toBeLessThan(200_100);
  });

  it("withholds an edited copy of a sensitive file, and names the original", async () => {
    await write(".env", "DB_HOST=FAKE-host\nDB_USER=FAKE-user\nDB_PASSWORD=FAKE-pass1\nMODE=FAKE-mode\n");
    await write("notes.txt", "before\n");
    const base = await commit();
    await write("backup.txt", "DB_HOST=FAKE-host\nDB_USER=FAKE-user\nDB_PASSWORD=FAKE-other\nMODE=FAKE-mode\nEXTRA=1234\n");
    await write("notes.txt", "after\n");
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain('(content withheld from reviewers: most of what it shows is in a sensitive file, ".env")');
    expect(patch).toContain("-before\n+after\n");
  });

  it("withholds only the lines of ordinary code that hold a secret of a sensitive file, hunk headers included", async () => {
    await write(".env", "API_KEY=FAKE-key-1\n");
    const code = ["key = 'FAKE-key-1'", ...Array.from({ length: 8 }, (_, i) => `  step(${i})`)];
    await write("app.py", `${code.join("\n")}\n`);
    const base = await commit();
    await write("app.py", `${[...code, "  last('FAKE-key-1')", "  end()"].join("\n")}\n`);
    await commit();

    const { patch } = await diffFrom(base);
    expect(patch).not.toContain("FAKE-");
    expect(patch).toContain('\n+(line withheld from reviewers: it holds a secret of a sensitive file, ".env")\n+  end()\n');
    expect(patch).toContain("\n   step(7)\n");
  });
});

describe("hunk headers next to sensitive files", () => {
  it.each([
    ["a long key that git cuts", `key = "${"FAKE-0a1b2c3d4e5f".repeat(8)}"`, ""],
    ["a key at the end of a long line", `client = connect("https://api.example.com/v1", "FAKE-0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d")`, ""],
    ["a key that the user's pattern cuts", 'key = "FAKE-0a1b2c3d4e5f6a7b8c9d"', "^(key = .{12})"],
  ])("never shows a part of %s", async (_, line, pattern) => {
    const repo = await mkdtemp(join(tmpdir(), "factory-hunk-"));
    const git = (...args: string[]) => execOk("git", ["-C", repo, ...args]);
    try {
      await git("init", "-q", "-b", "main");
      await git("config", "user.email", "factory@example.test");
      await git("config", "user.name", "factory");
      if (pattern) await git("config", "diff.own.xfuncname", pattern);
      await writeFile(join(repo, ".gitattributes"), pattern ? "*.py diff=own\n" : "");
      await writeFile(join(repo, ".env"), `API_KEY=${/FAKE-\w+(?:-\w+)*/.exec(line)![0]}\n`);
      const code = [line, ...Array.from({ length: 8 }, (_, i) => `  step(${i})`)];
      await writeFile(join(repo, "app.py"), `${code.join("\n")}\n`);
      await git("add", "-A");
      await git("commit", "-q", "-m", "one");
      const base = (await git("rev-parse", "HEAD")).trim();
      await writeFile(join(repo, "app.py"), `${[...code, "  end()"].join("\n")}\n`);
      await git("commit", "-q", "-a", "-m", "two");
      const { patch } = await new GitWorktrees(repo, "main").diff({ path: repo, branch: "main", baseRef: base });
      expect(patch).not.toContain("FAKE");
      expect(patch).toMatch(/\n@@ [-+,\d ]+ @@\n {3}step\(5\)\n/);
      expect(patch).toContain("+  end()\n");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe("GitWorktrees.reviewCopy gives the reviewers a copy without secrets", () => {
  let parent: string;
  let repo: string;
  const git = (...args: string[]) => execOk("git", ["-C", repo, ...args]);
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  };
  const commit = async () => {
    await git("add", "-A");
    await git("commit", "-q", "-m", "change");
    return (await git("rev-parse", "HEAD")).trim();
  };
  const copyFrom = (baseRef: string) => new GitWorktrees(repo, "main").reviewCopy({ path: repo, branch: "main", baseRef });

  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "factory-copy-"));
    repo = join(parent, "factory-7");
    await mkdir(repo);
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "factory@example.test");
    await git("config", "user.name", "factory");
    await git("config", "core.autocrlf", "false");
  });

  afterEach(async () => {
    await rm(parent, { recursive: true, force: true });
  });

  /** Every file under a folder, with its content. */
  async function contents(root: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isDirectory()) files[relative(root, path).replaceAll("\\", "/")] = entry.isFile() ? await readFile(path, "utf8") : "(not a file)";
    }
    return files;
  }

  it("holds the committed files, and notes in place of sensitive files, copies, lines with secrets and links", async () => {
    await write(".env", "API_KEY=FAKE-key-1\nA_HOST=FAKE-host\nA_USER=FAKE-user\n");
    await write("old.key", "FAKE-OLD\n");
    await write(".gitignore", "ignored/\n");
    await write("src/ñ a.ts", "one()\ncall('FAKE-key-1')\ntwo()\n");
    const base = await commit();
    await rm(join(repo, "old.key"));
    await write("moved.txt", "FAKE-OLD\n");
    await write("edited.txt", "A_HOST=FAKE-host\nA_USER=FAKE-user\nnew=FAKE-new\n");
    await write("ignored/.env", "FAKE-IGNORED\n");
    await write("ignored/out.txt", "FAKE-IGNORED\n");
    const link = (await execOk("git", ["-C", repo, "hash-object", "-w", "--stdin"], { input: "../../outside.txt" })).trim();
    await git("add", "-A");
    await git("update-index", "--add", "--cacheinfo", `120000,${link},link.txt`);
    await git("commit", "-q", "-m", "change");
    const before = [await git("status", "--porcelain"), await git("rev-parse", "HEAD")];

    const copy = await copyFrom(base);
    expect(copy.ws).toMatchObject({ branch: "main", baseRef: base });
    expect(relative(repo, copy.ws.path).startsWith("..")).toBe(true);
    expect(await contents(copy.ws.path)).toEqual({
      ".env": "(content withheld from reviewers: sensitive file)\n",
      ".gitignore": "ignored/\n",
      "edited.txt": '(content withheld from reviewers: most of what it shows is in a sensitive file, ".env")\n',
      "link.txt": "../../outside.txt",
      "moved.txt": '(content withheld from reviewers: its content is that of a sensitive file, "old.key")\n',
      "src/ñ a.ts": 'one()\n(line withheld from reviewers: it holds a secret of a sensitive file, ".env")\ntwo()\n',
    });
    expect([await git("status", "--porcelain"), await git("rev-parse", "HEAD")]).toEqual(before);

    await copy.remove();
    expect(await readdir(parent)).toEqual(["factory-7"]);
  });

  it.each([".gitattributes", ".git/info/attributes", "core.attributesFile"])("runs no git filter set in %s, so an encrypted file stays encrypted", async (place) => {
    const file = place === "core.attributesFile" ? "../attributes" : place;
    if (place === "core.attributesFile") await git("config", place, join(parent, "attributes"));
    await write(file, "*.txt filter=crypt\n");
    await git("config", "filter.crypt.clean", "sed s/FAKE-plain/encrypted/");
    await git("config", "filter.crypt.smudge", "sed s/encrypted/FAKE-plain/");
    await write("a.txt", "FAKE-plain\n");
    const copy = await copyFrom(await commit());
    expect((await contents(copy.ws.path))["a.txt"]).toBe("encrypted\n");
  });

  it("copies files whose names are not UTF-8, and withholds the sensitive ones", async () => {
    await write(".env", "API_KEY=FAKE-key-1\n");
    await write("blob", "one()\ncall('FAKE-key-1')\n");
    const text = (await git("hash-object", "-w", "blob")).trim();
    await write("blob", "FAKE-body\n");
    const key = (await git("hash-object", "-w", "blob")).trim();
    await rm(join(repo, "blob"));
    await git("add", "-A");
    const names = `100644 ${text}\tcaf\xe9.txt\x00100644 ${key}\tcaf\xe9.key\0`;
    execFileSync("git", ["-C", repo, "update-index", "-z", "--index-info"], { input: Buffer.from(names, "latin1") });
    await git("commit", "-q", "-m", "change");
    const copy = await copyFrom(await git("rev-parse", "HEAD").then((head) => head.trim()));
    const texts = await Promise.all((await readdir(copy.ws.path, { encoding: "buffer" })).map((name) => readFile(Buffer.concat([Buffer.from(`${copy.ws.path}/`), name]), "utf8")));
    expect(texts).toHaveLength(3);
    expect(texts.filter((text) => text.includes("FAKE-"))).toEqual([]);
    expect(texts.filter((text) => text.startsWith("(content withheld"))).toHaveLength(2);
    expect(texts.filter((text) => text.startsWith("one()\n(line withheld"))).toHaveLength(1);
  });

  it("copies a commit with names that differ only in case", async () => {
    await write("a.txt", "x\n");
    const base = await commit();
    const id = (await git("rev-parse", "HEAD:a.txt")).trim();
    await git("config", "core.ignorecase", "false");
    for (const name of ["README.md", "readme.md"]) await git("update-index", "--add", "--cacheinfo", `100644,${id},${name}`);
    await git("commit", "-q", "-m", "case");
    const copy = await copyFrom(base);
    const files = await contents(copy.ws.path);
    expect(files["a.txt"]).toBe("x\n");
    expect(Object.keys(files).some((name) => name.toLowerCase() === "readme.md")).toBe(true);
  });

  it("says which files a partial clone has not downloaded", async () => {
    await write("a.txt", "x\n");
    await write("far/b.txt", "y\n");
    await commit();
    await git("config", "uploadpack.allowFilter", "true");
    const source = repo;
    repo = join(parent, "partial");
    await execOk("git", ["clone", "-q", "--filter=blob:none", "--sparse", pathToFileURL(source).href, repo]);
    const copy = await copyFrom((await git("rev-parse", "HEAD")).trim());
    expect(await contents(copy.ws.path)).toEqual({ "a.txt": "x\n", "far/b.txt": "(content not shown: this partial clone has not downloaded it)\n" });
  });

  it("says why a copy failed, also when what it left cannot be removed", async () => {
    await write("a.txt", "one\n");
    const base = await commit();
    vi.mocked(writeReviewCopy).mockImplementationOnce(async (_root, _commit, target) => {
      await mkdir(target, { recursive: true });
      vi.mocked(rm).mockRejectedValueOnce(new Error("EBUSY"));
      throw new Error("the first error");
    });
    await expect(copyFrom(base)).rejects.toThrow("the first error");
  });

  it("replaces a copy left by a run that was stopped", async () => {
    await write("a.txt", "one\n");
    const base = await commit();
    const left = await copyFrom(base);
    await writeFile(join(left.ws.path, "stale.txt"), "stale\n");
    const copy = await copyFrom(base);
    expect(await contents(copy.ws.path)).toEqual({ "a.txt": "one\n" });
  });
});
