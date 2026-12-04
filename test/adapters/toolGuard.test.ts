import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILDER_BUILTIN_BASH, builderTools } from "../../src/adapters/claudeAgents.ts";
import { evaluateToolUse } from "../../src/adapters/toolGuard.ts";

const cwd = resolve("/work/app-worktrees/factory-issue-1");
const policy = { cwd, allowedTools: ["Read", "Edit", "Glob", "Bash(flutter test:*)", "Bash(flutter pub get)"] };

describe("evaluateToolUse", () => {
  it("allows listed tools on paths inside the worktree", () => {
    expect(evaluateToolUse("Read", { file_path: `${cwd}/lib/a.dart` }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Edit", { file_path: "lib/a.dart" }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Glob", { pattern: "**/*.dart" }, policy)).toEqual({ allow: true });
  });

  it("denies tools that are not listed, even ones the runtime considers safe", () => {
    expect(evaluateToolUse("Write", { file_path: "lib/a.dart" }, policy)).toEqual({ allow: false, reason: "tool Write is not allowed for this agent" });
    expect(evaluateToolUse("Bash", { command: "echo hi" }, policy)).toEqual({ allow: false, reason: 'command not in allowlist: "echo hi"' });
  });

  it("denies paths outside the worktree", () => {
    expect(evaluateToolUse("Edit", { file_path: "../../secrets.env" }, policy)).toMatchObject({ allow: false });
    expect(evaluateToolUse("Read", { file_path: resolve("/home/user/.ssh/id_rsa") }, policy)).toMatchObject({ allow: false });
    expect(evaluateToolUse("Glob", { pattern: "*", path: resolve("/") }, policy)).toMatchObject({ allow: false });
  });

  it("matches Bash prefix rules on word boundaries and exact rules exactly", () => {
    expect(evaluateToolUse("Bash", { command: "flutter test test/a_test.dart" }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Bash", { command: "flutter test" }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Bash", { command: "flutter testx" }, policy)).toMatchObject({ allow: false });
    expect(evaluateToolUse("Bash", { command: "flutter pub get" }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Bash", { command: "flutter pub get --offline" }, policy)).toMatchObject({ allow: false });
  });

  it("always allows the SDK's internal StructuredOutput tool", () => {
    expect(evaluateToolUse("StructuredOutput", { summary: "x" }, policy)).toEqual({ allow: true });
  });

  it("allows read-only tools in extra read roots, but never edits there", () => {
    const pubCache = resolve("/cache/pub");
    const withRoots = { ...policy, readRoots: [pubCache] };
    expect(evaluateToolUse("Read", { file_path: `${pubCache}/sqlite3/lib/a.dart` }, withRoots)).toEqual({ allow: true });
    expect(evaluateToolUse("Glob", { pattern: "*", path: pubCache }, withRoots)).toEqual({ allow: true });
    expect(evaluateToolUse("Edit", { file_path: `${pubCache}/sqlite3/lib/a.dart` }, withRoots)).toMatchObject({ allow: false });
    expect(evaluateToolUse("Read", { file_path: resolve("/cache/pub-evil/x") }, withRoots)).toMatchObject({ allow: false });
  });

  it("lets read-only tools open the runtime's spilled tool output, and nothing else under ~/.claude", () => {
    const spilled = resolve(homedir(), ".claude", "projects", "D--wt", "session-1", "tool-results", "b1.txt");
    expect(evaluateToolUse("Read", { file_path: spilled }, policy)).toEqual({ allow: true });
    expect(evaluateToolUse("Edit", { file_path: spilled }, policy)).toMatchObject({ allow: false });
    const transcript = resolve(homedir(), ".claude", "projects", "D--wt", "session-1.jsonl");
    expect(evaluateToolUse("Read", { file_path: transcript }, policy)).toMatchObject({ allow: false });
  });

  it("denies command chaining, substitution and redirection even after an allowed prefix", () => {
    for (const command of [
      "flutter test; git push",
      "flutter test && rm -rf lib",
      "flutter test | tee out",
      "flutter test $(curl x)",
      "flutter test `id`",
      "flutter test > /etc/x",
      "flutter test\ngit push",
    ]) {
      expect(evaluateToolUse("Bash", { command }, policy), command).toMatchObject({ allow: false });
    }
  });

  it("allows metacharacters that quotes make literal, such as a test name pattern", () => {
    for (const command of [
      'flutter test test/a_test.dart -t "meanwhile|cleared"',
      "flutter test --name 'a; b && c'",
      'flutter test --plain-name "x > y < z"',
      "flutter test --name 'it''s|ok'",
      'flutter test --name "say \\"a|b\\""',
      "flutter test --name '$(not run)'",
      'flutter test "$HOME/x" $PUB_CACHE',
    ]) {
      expect(evaluateToolUse("Bash", { command }, policy), command).toEqual({ allow: true });
    }
  });

  it("still denies what quotes do not neutralise", () => {
    for (const command of [
      'flutter test "$(curl x)"',
      'flutter test "`id`"',
      'flutter test -t "a|b" | tee out',
      'flutter test -t "a|b',
      "flutter test -t 'a|b",
      "flutter test a\\|b",
      "flutter test -t 'a\nb'",
      'flutter test -t "a" ; git push',
      // ANSI-C quoting: \' escapes the quote, so bash leaves the quote where a plain scanner would not.
      "flutter test $'\\'' ; echo PWNED #'",
      "flutter test $'\\'' > PWNFILE #'",
      // Arithmetic evaluation of a stored payload runs the command without a literal "$(" in the text.
      "flutter test ${x:='a[$''(touch M)]'} $[x]",
      "flutter test ${x:='a[$''(touch M)]'} ${z[x]}",
      'flutter test "${x:=a[\\$(touch M)]}" $[x]',
      'flutter test "${HOME}"',
      "flutter test $((1+1))",
    ]) {
      expect(evaluateToolUse("Bash", { command }, policy), command).toMatchObject({ allow: false });
    }
  });
});

describe("guarded git rm", () => {
  const builder = { cwd, allowedTools: [...policy.allowedTools, ...BUILDER_BUILTIN_BASH] };
  const run = (command: string, p = builder) => evaluateToolUse("Bash", { command }, p);

  it("lets the builder delete plain relative paths inside the worktree", () => {
    for (const command of ["git rm src/a.ts test/b.test.ts", "git rm -r -f -q src/old", "git rm -- src/a.ts", "git rm sub/../x.ts"]) {
      expect(run(command), command).toEqual({ allow: true });
    }
  });

  it("denies shell expansions that bash would apply to git rm arguments", () => {
    for (const command of [
      "git rm -r {.,.}", "git rm -r -f {.factory,.factory}", "git rm {.factory/project.json,a}",
      "git rm .fac{tory,tory}/project.json", "git rm {--cached,a}", "git rm -r {--pathspec-from-file=list,-r}",
      "git rm {a..c}", "git rm x{,}", "git rm @(.factory)", "git rm -r !(keep)", "git rm +(.factory)",
      "git rm x -- --ignore-unmatch --cached b", "git rm a b", "git rm  a", "git rm 'src/{x}.ts'", 'git rm "a b"',
      "git rm -- -x", "git rm a#b", "git rm café.ts", "git rm a%b", "git rm a^b", "git rm a!b", "git rm a(b)",
    ]) {
      expect(run(command), command).toMatchObject({ allow: false });
    }
  });

  it("allows ordinary paths of safe characters", () => {
    for (const command of ["git rm src/a.ts test/b.test.ts", "git rm -r -f -- src/old-dir", "git rm docs/My_File-2.v1.md", "git rm src/@types/x.d.ts", "git rm a.ts\tb.ts"]) {
      expect(run(command), command).toEqual({ allow: true });
    }
  });

  it("denies git rm without the builder built-in, and plain rm even with it", () => {
    expect(run("git rm src/a.ts", policy)).toEqual({ allow: false, reason: 'command not in allowlist: "git rm src/a.ts"' });
    for (const command of ["rm src/a.ts", "git clean -fd", "del a.ts", "Remove-Item a.ts"]) {
      expect(run(command), command).toMatchObject({ allow: false });
    }
  });

  it("denies escapes, protected paths, expansion, unknown flags and options before rm", () => {
    for (const command of [
      "git rm ../x",
      "git rm /etc/x",
      "git rm sub/../../x",
      "git rm C:/x",
      "git rm .",
      "git rm sub/..",
      "git rm .git/config",
      "git rm -r .git",
      "git rm .factory/project.json",
      "git rm .GIT/x",
      "git rm sub/.git/x",
      "git rm ./.Factory/x",
      "git rm src/*.ts",
      "git rm src/a?.ts",
      "git rm 'src/[a].ts'",
      "git rm ~/x",
      "git rm $HOME/x",
      'git rm "$HOME/x"',
      "git rm :(top)x",
      "git rm src\\a.ts",
      "git rm --cached src/a.ts",
      "git rm -n src/a.ts",
      "git rm --pathspec-from-file=x",
      "git rm -rf src/a.ts",
      "git -C .. rm x",
      "git --git-dir=x rm a",
      "git rm",
      "git rm -r",
      "git rm ''",
      "git rm a; rm -rf /",
      "git rm a && git push",
    ]) {
      expect(run(command), command).toMatchObject({ allow: false });
    }
  });

  it("still applies the dedicated checks when a project lists git rm as a plain prefix rule", () => {
    const configured = { cwd, allowedTools: [...policy.allowedTools, "Bash(git rm:*)"] };
    expect(run("git rm src/a.ts", configured)).toEqual({ allow: true });
    expect(run("git rm ../x", configured)).toMatchObject({ allow: false });
    expect(run("git rm --cached a", configured)).toMatchObject({ allow: false });
    expect(run("git rm .git/config", configured)).toMatchObject({ allow: false });
  });

  it("gives the builder the built-in on top of its project rules, in every project", () => {
    expect(builderTools(["Bash(npm install)"])).toEqual(expect.arrayContaining(["Edit", "Write", "Bash(npm install)", "Bash(git rm:*)"]));
    expect(builderTools([])).toContain("Bash(git rm:*)");
  });

  it("explains why a path is refused", () => {
    expect(run("git rm ../x")).toMatchObject({ reason: expect.stringContaining("outside the worktree") });
    expect(run("git rm .git/x")).toMatchObject({ reason: expect.stringContaining("protected") });
    expect(run("git rm --cached x")).toMatchObject({ reason: expect.stringContaining("--cached is not allowed") });
  });

  it("deletes a tracked file in a real repository with the accepted arguments", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-gitrm-"));
    try {
      const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
      git("init", "-q");
      mkdirSync(join(dir, "src"));
      writeFileSync(join(dir, "src", "a.ts"), "x");
      git("add", ".");
      git("-c", "user.email=a@b.c", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
      const command = "git rm -q src/a.ts";
      expect(evaluateToolUse("Bash", { command }, { cwd: dir, allowedTools: BUILDER_BUILTIN_BASH })).toEqual({ allow: true });
      git("rm", "-q", "src/a.ts");
      expect(existsSync(join(dir, "src", "a.ts"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
