import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  it("a bang or a BREAKING CHANGE footer is breaking: always major, also while 0.x", () => {
    const bang = entries(commit("feat(api)!: drop x"));
    const footer = entries(commit("fix: y", "Explains.\n\nBREAKING CHANGE: x is gone"));
    expect(bang[0]).toMatchObject({ breaking: true, scope: "api" });
    expect(footer[0]).toMatchObject({ breaking: true, breakingNote: "x is gone" });
    expect(nextVersion("0.1.0", entries(commit("feat!: drop x")))).toEqual({ version: "1.0.0", level: "major" });
    expect(nextVersion("0.4.2", bang)).toEqual({ version: "1.0.0", level: "major" });
    expect(nextVersion("0.4.2", footer)).toEqual({ version: "1.0.0", level: "major" });
    expect(nextVersion("1.4.2", bang)).toEqual({ version: "2.0.0", level: "major" });
    expect(nextVersion("1.4.2", footer)).toEqual({ version: "2.0.0", level: "major" });
  });

  it("accepts the hyphen form, and only in the trailing footer block", () => {
    expect(entries(commit("fix: a", "BREAKING-CHANGE: b"))[0]).toMatchObject({ breaking: true, breakingNote: "b" });
    expect(entries(commit("fix: a", "Why.\n\nCloses #1\nBREAKING CHANGE: b"))[0]).toMatchObject({ breaking: true });
    // In prose it is not a footer; in a trailer paragraph it counts wherever it sits.
    expect(entries(commit("fix: a", "Intro.\n\nBREAKING CHANGE: b\n\nMore prose."))[0]).toMatchObject({ breaking: true, breakingNote: "b" });
    expect(entries(commit("fix: a", "Prose first\nBREAKING CHANGE: b"))[0]?.breaking).toBe(false);
    expect(entries(commit("fix: a", "We said BREAKING CHANGE: b in prose"))[0]?.breaking).toBe(false);
    expect(entries(commit("fix: a", "Closes #1\r\nBREAKING CHANGE: crlf"))[0]).toMatchObject({ breaking: true, breakingNote: "crlf" });
  });

  it("reads the type case-insensitively", () => {
    expect(entries(commit("Feat(Cli): Add x"))[0]).toMatchObject({ type: "feat", scope: "Cli" });
    expect(nextVersion("0.1.0", entries(commit("FIX: y")))?.level).toBe("patch");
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

  const sha = (n: number) => n.toString(16).padStart(40, "0");
  const revertBody = (n: number) => `This reverts commit ${sha(n)}.`;

  it("pairs a revert by the sha in its body, a revert of a revert restoring the commit", () => {
    const x = commit("feat: add x", "", { sha: sha(1) });
    const r1 = commit('Revert "feat: add x"', revertBody(1), { sha: sha(2) });
    const r2 = commit('Revert "Revert "feat: add x""', revertBody(2), { sha: sha(3) });
    expect(entries(r1, x)).toEqual([]);
    const restored = entries(r2, r1, x);
    expect(restored.map((e) => e.raw)).toEqual(["feat: add x"]);
    expect(nextVersion("0.1.0", restored)?.level).toBe("minor");
    // Three reverts: undone again.
    const r3 = commit('Revert "Revert "Revert "feat: add x"""', revertBody(3), { sha: sha(4) });
    expect(entries(r3, r2, r1, x)).toEqual([]);
  });

  it("pairs by sha even when the subjects differ, and leaves a revert of an older release alone", () => {
    const x = commit("feat: add x", "", { sha: sha(1) });
    expect(entries(commit('Revert "something else"', revertBody(1)), x)).toEqual([]);
    expect(entries(commit('Revert "feat: add x"', revertBody(9)), x).map((e) => e.type)).toEqual(["revert", "feat"]);
  });

  it("pairs by subject when the body has no sha, with or without the (#N) suffix", () => {
    expect(entries(commit('Revert "feat: x (#12)"'), commit("feat: x (#12)"))).toEqual([]);
    expect(entries(commit('Revert "feat: x" (#13)'), commit("feat: x (#12)"))).toEqual([]);
  });

  it("reverting a merge drops the commits that merge brought", () => {
    const a = commit("feat: a", "", { sha: sha(1) });
    const merge = commit("Merge pull request #5 from acme/a", "feat: a", { sha: sha(2), merge: true, brought: [sha(1)] });
    const revert = commit('Revert "Merge pull request #5 from acme/a"', `This reverts commit ${sha(2)}, reversing changes made to ${sha(7)}.`, { sha: sha(3) });
    const other = commit("fix: other");
    const list = entries(revert, other, merge, a);
    expect(list.map((e) => e.raw)).toEqual(["fix: other"]);
    expect(nextVersion("0.1.0", list)?.level).toBe("patch");
    // Reverting that revert brings the PR back.
    const again = commit('Revert "Revert "Merge pull request #5 from acme/a""', revertBody(3), { sha: sha(4) });
    expect(entries(again, revert, merge, a).map((e) => e.raw)).toEqual(["feat: a"]);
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

  it("a Reapply after a Revert counts the feature again; Revert, Reapply, Revert ends reverted", () => {
    commitFile("feat: add x");
    const x = g("rev-parse", "HEAD").trim();
    commitFile('Revert "feat: add x"', `This reverts commit ${x}.`);
    expect(() => prepareRelease({ cwd: dir, dryRun: true, now })).toThrow("Nothing to release");
    const r1 = g("rev-parse", "HEAD").trim();
    commitFile('Reapply "feat: add x"', `This reverts commit ${r1}.`);
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.2.0", level: "minor" });
    const r2 = g("rev-parse", "HEAD").trim();
    commitFile('Revert "Reapply "feat: add x""', `This reverts commit ${r2}.`);
    expect(() => prepareRelease({ cwd: dir, dryRun: true, now })).toThrow("Nothing to release");
  });

  it("a Reapply without a sha in the body pairs with the matching Revert by subject", () => {
    commitFile("feat: add x");
    commitFile('Revert "feat: add x"');
    commitFile('Reapply "feat: add x"');
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.2.0", level: "minor" });
  });

  it.each([
    ["Signed-off-by", "BREAKING CHANGE: x is gone\n\nSigned-off-by: A <a@example.com>"],
    ["a Co-Authored-By paragraph", "BREAKING CHANGE: x is gone\n\nCo-authored-by: B <b@example.com>"],
    ["free text", "BREAKING CHANGE: x is gone\n\nSee the migration guide for details."],
    ["the hyphen form", "BREAKING-CHANGE: x is gone\n\nSigned-off-by: A <a@example.com>"],
  ])("a breaking footer followed by %s is still a major bump", (_name, body) => {
    commitFile("fix: y", body);
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "1.0.0", level: "major" });
  });

  it("a real git revert chain: revert, revert of the revert, and a third revert", () => {
    commitFile("feat: add x");
    const revert = () => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "revert", "--no-edit", "HEAD"], { cwd: dir });
    revert();
    revert();
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.2.0", level: "minor" });
    revert();
    expect(() => prepareRelease({ cwd: dir, dryRun: true, now })).toThrow("Nothing to release");
  });

  it("a breaking footer in a non-final trailer paragraph is a major bump", () => {
    commitFile("fix: y", "Why.\n\nRefs #4\nBREAKING CHANGE: x is gone\n\nSigned-off-by: A <a@example.com>");
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "1.0.0", level: "major" });
  });

  it("a plain fix without a breaking footer stays a patch", () => {
    commitFile("fix: y", "Explains.\n\nSigned-off-by: A <a@example.com>");
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.1.1", level: "patch" });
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

  it("ignores a v* tag that HEAD cannot reach", () => {
    g("checkout", "-b", "other");
    commitFile("feat: elsewhere");
    g("tag", "v9.0.0");
    g("checkout", "main");
    commitFile("fix: here");
    // v9.0.0 is on another branch: using it would raise a mismatch, and the base would be wrong.
    expect(prepareRelease({ cwd: dir, dryRun: true, now })).toMatchObject({ version: "0.1.1", since: undefined });
  });

  it("refuses a package.json or lock with a byte order mark, writing nothing", () => {
    commitFile("feat: first");
    const original = readFileSync(join(dir, "package.json"), "utf8");
    writeFileSync(join(dir, "package.json"), "﻿" + original);
    g("commit", "-am", "chore: bom");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("package.json starts with a byte order mark");
    writeFileSync(join(dir, "package.json"), original);
    writeFileSync(join(dir, "package-lock.json"), "﻿" + readFileSync(join(dir, "package-lock.json"), "utf8"));
    g("commit", "-am", "chore: lock bom");
    expect(() => prepareRelease({ cwd: dir, dryRun: false, now })).toThrow("package-lock.json starts with a byte order mark");
    expect(pkgVersion()).toBe("0.1.0");
    expect(readdirSync(dir)).not.toContain("release-notes");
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

describe("release workflow script, run against a stubbed gh", () => {
  const windows = process.platform === "win32";
  const bash = windows ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const hasBash = !windows || existsSync(bash);
  const yml = readFileSync(join(repoRoot, ".github", "workflows", "release.yml"), "utf8").replaceAll("\r\n", "\n").split("\n");
  const script = yml
    .slice(yml.findIndex((l) => l.trim() === "run: |") + 1)
    .map((l) => l.slice(10))
    .join("\n");
  // The stub is a shell function defined inside the script, so the real gh can never be reached; calls are recorded.
  const stub = 'gh() { echo "$@" >> calls.txt; if [ "$1" = api ]; then return "$GH_API"; fi; }\n';
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "factory-workflow-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (version: string, tagExists: boolean, notes: boolean) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    if (notes) {
      mkdirSync(join(dir, "release-notes"));
      writeFileSync(join(dir, "release-notes", `v${version}.md`), "notes");
    }
    writeFileSync(join(dir, "run.sh"), stub + script);
    const result = spawnSync(bash, ["run.sh"], { cwd: dir, encoding: "utf8", env: { ...process.env, GH_API: tagExists ? "0" : "1", GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: "abc123" } });
    const calls = existsSync(join(dir, "calls.txt")) ? readFileSync(join(dir, "calls.txt"), "utf8").replaceAll("\r", "").trim().split("\n") : [];
    return { result, calls };
  };

  it.skipIf(!hasBash)("does nothing when the tag already exists", () => {
    const { result, calls } = run("1.2.3", true, true);
    expect(result.status).toBe(0);
    expect(calls).toEqual(["api repos/acme/shop/git/ref/tags/v1.2.3"]);
  });

  it.skipIf(!hasBash)("ends successfully with a notice, creating nothing, when the notes file is missing", () => {
    const { result, calls } = run("1.2.3", false, false);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::notice::No release-notes/v1.2.3.md");
    expect(calls).toEqual(["api repos/acme/shop/git/ref/tags/v1.2.3"]);
  });

  it.skipIf(!hasBash)("creates the tag and release from the notes file when the tag is new", () => {
    const { result, calls } = run("1.2.3", false, true);
    expect(result.status).toBe(0);
    expect(calls).toEqual(["api repos/acme/shop/git/ref/tags/v1.2.3", "release create v1.2.3 --repo acme/shop --target abc123 --title v1.2.3 --notes-file release-notes/v1.2.3.md"]);
  });

  it.skipIf(!hasBash)("fails on a version that is not MAJOR.MINOR.PATCH, before any gh call", () => {
    const { result, calls } = run("1.2", false, true);
    expect(result.status).toBe(1);
    expect(calls).toEqual([]);
  });
});
