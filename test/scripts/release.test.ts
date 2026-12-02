import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isExcluded } from "../../.github/scripts/pr-policy.ts";
import { nextVersion, parseCommit, prepareRelease, readCommits, releaseEntries, renderNotes, type Commit } from "../../scripts/release.ts";

const repoRoot = resolve(__dirname, "..", "..");
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

const commit = (subject: string, body = "", over: Partial<Commit> = {}): Commit => ({ sha: `sha-${subject}`, subject, body, merge: false, ...over });
const entries = (...commits: Commit[]) => releaseEntries(commits);

describe("version computation over commit lists", () => {
  it("feat is a minor bump", () => {
    expect(nextVersion("0.1.0", entries(commit("feat: add x"), commit("fix: y")))).toEqual({ version: "0.2.0", level: "minor" });
  });

  it("fix alone is a patch bump", () => {
    expect(nextVersion("0.1.0", entries(commit("fix(cli): y"), commit("docs: z")))).toEqual({ version: "0.1.1", level: "patch" });
  });

  it("docs, chore, test and non-conventional commits release nothing", () => {
    expect(nextVersion("0.1.0", entries(commit("docs: a"), commit("chore: b"), commit("test: c"), commit("tidy up")))).toBeUndefined();
  });

  it("a bang or a BREAKING CHANGE footer is breaking: minor while 0.x, major from 1.0", () => {
    const bang = entries(commit("feat(api)!: drop x"));
    const footer = entries(commit("fix: y", "Explains.\n\nBREAKING CHANGE: x is gone"));
    expect(bang[0]).toMatchObject({ breaking: true, scope: "api" });
    expect(footer[0]).toMatchObject({ breaking: true, breakingNote: "x is gone" });
    expect(nextVersion("0.4.2", bang)).toEqual({ version: "0.5.0", level: "minor" });
    expect(nextVersion("0.4.2", footer)).toEqual({ version: "0.5.0", level: "minor" });
    expect(nextVersion("1.4.2", bang)).toEqual({ version: "2.0.0", level: "major" });
    expect(nextVersion("1.4.2", footer)).toEqual({ version: "2.0.0", level: "major" });
  });

  it("skips merge commits and counts the commits they brought", () => {
    const list = entries(commit("Merge pull request #7 from acme/x", "feat: title of the PR", { merge: true }), commit("fix: real change", "", { pr: 7 }));
    expect(list.map((e) => e.raw)).toEqual(["fix: real change"]);
    expect(nextVersion("0.1.0", list)?.version).toBe("0.1.1");
  });

  it("leaves out the release commit itself", () => {
    expect(entries(commit("chore(release): v0.2.0"))).toEqual([]);
  });

  it("a revert cancels the commit it undoes when both are in the range", () => {
    const list = entries(commit('Revert "feat: add x"'), commit("fix: y"), commit("feat: add x"));
    expect(list.map((e) => e.raw)).toEqual(["fix: y"]);
    expect(nextVersion("0.1.0", list)?.version).toBe("0.1.1");
  });

  it("a revert of a commit from an earlier release is a patch, listed under Other", () => {
    const list = entries(commit('Revert "feat: shipped before"'));
    expect(nextVersion("0.3.0", list)).toEqual({ version: "0.3.1", level: "patch" });
    expect(renderNotes("0.3.1", "2026-01-02", list)).toContain('## Other\n\n- Revert "feat: shipped before"');
  });

  it("reads the PR number, issue footers and ignores a self reference", () => {
    expect(parseCommit(commit("feat(tui): add y (#12)", "Closes #34\nRefs #35\nFixes #12"))).toMatchObject({ raw: "feat(tui): add y", description: "add y", pr: 12, issues: [34, 35] });
  });
});

describe("release notes", () => {
  const list = entries(
    commit("fix(setup): repair z (#3)"),
    commit("docs: explain"),
    commit("feat(cli)!: new flag meaning (#2)", "BREAKING CHANGE: --x now means y"),
    commit("feat: add w", "Closes #9"),
    commit("tidy up"),
  );

  it("groups by type with PR and issue links", () => {
    expect(renderNotes("0.2.0", "2026-12-02", list, "https://github.com/acme/shop")).toBe(
      [
        "# v0.2.0",
        "",
        "Released 2026-12-02.",
        "",
        "## Breaking changes",
        "",
        "- **cli:** --x now means y ([#2](https://github.com/acme/shop/pull/2))",
        "",
        "## Features",
        "",
        "- add w ([#9](https://github.com/acme/shop/issues/9))",
        "",
        "## Fixes",
        "",
        "- **setup:** repair z ([#3](https://github.com/acme/shop/pull/3))",
        "",
        "## Other",
        "",
        "- docs: explain",
        "- tidy up",
        "",
      ].join("\n"),
    );
  });

  it("writes plain references when the repository URL is unknown", () => {
    expect(renderNotes("0.2.0", "2026-12-02", list)).toContain("- **setup:** repair z (#3)");
  });

  it("is not counted by the PR size policy", () => {
    expect(isExcluded("release-notes/v0.2.0.md")).toBe(true);
    expect(isExcluded("release-notes/README.md")).toBe(true);
  });
});

describe("prepareRelease in a temporary git repository", () => {
  let dir: string;
  const g = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  const commitFile = (message: string, body?: string) => {
    writeFileSync(join(dir, "note.txt"), `${message}\n${Math.random()}`);
    g("add", "-A");
    g("commit", "-m", message, ...(body ? ["-m", body] : []));
  };
  const writeJson = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
  const pkgVersion = () => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;
  const now = new Date("2026-12-02T10:00:00Z");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "factory-release-"));
    g("init", "-b", "main");
    writeJson("package.json", { name: "demo", version: "0.1.0", scripts: { test: "x" } });
    writeJson("package-lock.json", { name: "demo", version: "0.1.0", lockfileVersion: 3, packages: { "": { name: "demo", version: "0.1.0" }, "node_modules/dep": { version: "0.1.0" } } });
    commitFile("chore: init");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("with no tag, reads all history; a dry run prints and writes nothing", () => {
    commitFile("feat: first");
    commitFile("fix: second");
    const result = prepareRelease({ cwd: dir, dryRun: true, now });
    expect(result).toMatchObject({ version: "0.2.0", level: "minor", since: undefined, written: [] });
    expect(result.notes).toContain("## Features\n\n- first");
    expect(pkgVersion()).toBe("0.1.0");
    expect(readdirSync(dir)).not.toContain("release-notes");
    expect(g("status", "--porcelain")).toBe("");
  });

  it("writes the root versions of package.json and package-lock.json and the notes, nothing else", () => {
    commitFile("fix: second");
    const result = prepareRelease({ cwd: dir, dryRun: false, now });
    expect(result.written).toEqual(["package.json", "package-lock.json", "release-notes/v0.1.1.md"]);
    expect(pkgVersion()).toBe("0.1.1");
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    expect(lock.version).toBe("0.1.1");
    expect(lock.packages[""].version).toBe("0.1.1");
    expect(lock.packages["node_modules/dep"].version).toBe("0.1.0");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts).toEqual({ test: "x" });
    expect(readFileSync(join(dir, "release-notes", "v0.1.1.md"), "utf8")).toBe("# v0.1.1\n\nReleased 2026-12-02.\n\n## Fixes\n\n- second\n\n## Other\n\n- chore: init\n");
  });

  it("keeps CRLF line endings", () => {
    const text = readFileSync(join(dir, "package.json"), "utf8").replaceAll("\n", "\r\n");
    writeFileSync(join(dir, "package.json"), text);
    g("commit", "-am", "chore: crlf");
    commitFile("feat: first");
    prepareRelease({ cwd: dir, dryRun: false, now });
    const after = readFileSync(join(dir, "package.json"), "utf8");
    expect(after).toContain('"version": "0.2.0"');
    expect(after.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("with a tag, reads only the commits after it, and a release commit is not a change", () => {
    commitFile("feat: old");
    g("tag", "v0.1.0");
    commitFile("docs: later");
    expect(() => prepareRelease({ cwd: dir, dryRun: true, now })).toThrow("Nothing to release since v0.1.0");
    commitFile("fix: newer");
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.1.1", since: "v0.1.0" });
  });

  it("takes the PR number from a merge commit for the commits it brought", () => {
    g("checkout", "-b", "feat/x");
    commitFile("feat: add x");
    g("checkout", "main");
    g("merge", "--no-ff", "feat/x", "-m", "Merge pull request #7 from acme/x", "-m", "feat: add x");
    const commits = readCommits(dir);
    expect(commits.filter((c) => c.merge).map((c) => c.subject)).toEqual(["Merge pull request #7 from acme/x"]);
    expect(commits.find((c) => c.subject === "feat: add x")?.pr).toBe(7);
    expect(prepareRelease({ cwd: dir, dryRun: true, now }).notes).toContain("- add x (#7)");
  });

  it("links to GitHub when origin is a GitHub repository", () => {
    g("remote", "add", "origin", "https://github.com/acme/shop.git");
    commitFile("feat: first (#4)");
    expect(prepareRelease({ cwd: dir, dryRun: true, now }).notes).toContain("[#4](https://github.com/acme/shop/pull/4)");
  });

  it("refuses a dirty tree, writing nothing", () => {
    commitFile("feat: first");
    writeFileSync(join(dir, "stray.txt"), "x");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("The working tree is not clean");
    expect(pkgVersion()).toBe("0.1.0");
  });

  it("refuses when nothing is releasable", () => {
    commitFile("docs: only");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("Nothing to release since the first commit");
  });

  it("refuses when package.json and the last tag disagree", () => {
    g("tag", "v0.5.0");
    commitFile("feat: first");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("package.json is at 0.1.0 but the last tag is v0.5.0");
  });

  it("refuses to overwrite existing notes and writes nothing", () => {
    commitFile("feat: first");
    mkdirSync(join(dir, "release-notes"));
    writeFileSync(join(dir, "release-notes", "v0.2.0.md"), "old");
    g("add", "-A");
    g("commit", "-m", "chore: notes");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("release-notes/v0.2.0.md already exists");
    expect(pkgVersion()).toBe("0.1.0");
  });

  it("--version overrides the computed one only upwards", () => {
    commitFile("fix: first");
    expect(prepareRelease({ cwd: dir, dryRun: true, version: "1.0.0", now })).toMatchObject({ version: "1.0.0", level: "override" });
    expect(() => prepareRelease({ cwd: dir, dryRun: true, version: "0.1.0", now })).toThrow("--version 0.1.0 must be greater than 0.1.0");
  });

  it("refuses a package.json it would reformat, writing nothing", () => {
    writeFileSync(join(dir, "package.json"), '{"name":"demo","version":"0.1.0"}\n');
    g("commit", "-am", "chore: compact");
    commitFile("feat: first");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("package.json is not formatted as npm writes it");
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe('{"name":"demo","version":"0.1.0"}\n');
  });

  it("runs as a script: dry run exits 0 and prints the notes, a refusal exits 1", () => {
    commitFile("feat: first");
    const run = (...args: string[]) => spawnSync(process.execPath, [TSX_CLI, join(repoRoot, "scripts", "release.ts"), ...args], { cwd: dir, encoding: "utf8" });
    const dry = run("--dry-run");
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("Next version: 0.2.0 (minor bump, since the first commit)");
    expect(dry.stdout).toContain("Dry run: nothing was written.");
    expect(g("status", "--porcelain")).toBe("");
    writeFileSync(join(dir, "stray.txt"), "x");
    const refused = run();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe("The working tree is not clean: commit or stash your changes first.\n");
    expect(refused.stdout).toBe("");
  }, 60_000);
});

describe("release workflow file", () => {
  const text = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8").replaceAll("\r\n", "\n");
  const lines = text.split("\n");
  const code = lines.filter((l) => !l.trim().startsWith("#")).join("\n");

  it("runs on push to main and on manual dispatch only", () => {
    expect(code).toMatch(/^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n/m);
    expect(code).not.toMatch(/pull_request|schedule:/);
  });

  it("grants nothing by default and contents: write to the one job only", () => {
    expect(code).toMatch(/^permissions: \{\}$/m);
    expect([...code.matchAll(/^\s+contents: write$/gm)]).toHaveLength(1);
    expect(code.match(/^ +permissions:/gm)).toHaveLength(1);
    expect(code).not.toMatch(/write-all|id-token|pull-requests: write|actions: write/);
  });

  it("pins every action by commit SHA, and uses no actions beyond ci.yml's", () => {
    const uses = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    for (const u of uses) expect(ci).toContain(u);
  });

  it("needs no secret beyond the default token", () => {
    const secrets = [...code.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
    expect(secrets).toEqual(["GITHUB_TOKEN"]);
  });

  it("serializes runs, never cancels a publishing run and only runs on main", () => {
    expect(code).toMatch(/concurrency:\n  group: release\n  cancel-in-progress: false/);
    expect(code).toContain("if: github.ref == 'refs/heads/main'");
  });

  it("is idempotent: it looks for the tag first, exits when it exists and never moves or deletes one", () => {
    const guard = code.indexOf("git/ref/tags/");
    const create = code.indexOf("gh release create");
    expect(guard).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(guard);
    expect(code.slice(guard, create)).toContain("exit 0");
    expect(code).toContain('--notes-file "$notes"');
    expect(code).not.toMatch(/--force|git tag|git push|release delete|release edit|git\/refs|-X (PATCH|DELETE)/);
  });
});
