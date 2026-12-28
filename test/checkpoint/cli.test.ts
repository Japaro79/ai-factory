import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkCommand } from "../../src/checkpoint/cli.ts";

let repo: string;
let home: string;
let settings: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "factory-checkcli-"));
  home = await mkdtemp(join(tmpdir(), "factory-checkcli-home-"));
  settings = join(home, "check.json");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  await writeFile(join(repo, "run.ts"), 'import { exec } from "node:child_process";\n');
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe("factory check", () => {
  it("assess prints JSON with the risk, whether it is due and the consent question", async () => {
    const r = await checkCommand({ action: "assess", cwd: repo }, { settings });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.output)).toMatchObject({ level: "high", due: true, dueReason: "high_risk" });
  });

  it("assess can only raise the risk, with a valid item and a reason", async () => {
    await writeFile(join(repo, "run.ts"), "export const x = 1;\n");
    const raised = await checkCommand({ action: "assess", cwd: repo, escalateItem: "4", escalateReason: "shared lock" }, { settings });
    expect(JSON.parse(raised.output)).toMatchObject({ level: "high", due: true });
    expect((await checkCommand({ action: "assess", cwd: repo, escalateItem: "9", escalateReason: "x" }, { settings })).code).toBe(1);
    expect((await checkCommand({ action: "assess", cwd: repo, escalateItem: "2" }, { settings })).code).toBe(1);
  });

  it("review refuses without the user's consent and a reason, then approves and seals once every lens is captured", async () => {
    // Like a host agent, each result echoes the nonce of the task it answers.
    let nonce = "";
    const deps = { settings, stdin: async () => JSON.stringify({ nonce, complete: true, inspected: "all", findings: [] }) };
    const nonceOf = (output: string, lens: string) => (JSON.parse(output).tasks as Array<{ lens: string; nonce: string }>).find((t) => t.lens === lens)!.nonce;
    expect((await checkCommand({ action: "review", cwd: repo, lenses: "security", reason: "r" }, deps)).output).toMatch(/consent/);
    expect((await checkCommand({ action: "review", cwd: repo, lenses: "security", consent: "yes" }, deps)).output).toMatch(/reason/);
    const started = await checkCommand({ action: "review", cwd: repo, lenses: "security,proof", reason: "new process call", consent: "yes" }, deps);
    expect(started.code).toBe(2);
    expect(JSON.parse(started.output)).toMatchObject({ outcome: "review_pending", lenses: ["security", "proof"] });
    nonce = nonceOf(started.output, "security");
    expect((await checkCommand({ action: "capture", cwd: repo, lens: "security" }, deps)).code).toBe(2);
    nonce = nonceOf(started.output, "proof");
    const ok = await checkCommand({ action: "capture", cwd: repo, lens: "proof" }, deps);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.output)).toMatchObject({ outcome: "approved", lenses: ["security", "proof"] });
    expect(JSON.parse((await checkCommand({ action: "assess", cwd: repo }, { settings })).output).dueReason).toBe("already_reviewed");
  });

  it("mode switches and reports which setting decided", async () => {
    expect((await checkCommand({ action: "mode", arg: "status", cwd: repo }, { settings })).output).toBe("Checkpoint: on (decided by default)");
    expect((await checkCommand({ action: "mode", arg: "off", cwd: repo, scope: "repo" }, { settings })).output).toBe("Checkpoint: off (decided by repo)");
    expect((await checkCommand({ action: "mode", arg: "maybe", cwd: repo }, { settings })).code).toBe(1);
  });

  it("hook reads the payload from stdin and prints the reminder JSON or nothing", async () => {
    const stdin = (name: string) => async () => JSON.stringify({ hook_event_name: name, session_id: "s", cwd: repo });
    await rm(join(repo, "run.ts"));
    expect((await checkCommand({ action: "hook", cwd: repo }, { settings, stdin: stdin("SessionStart") })).output).toBe("");
    await writeFile(join(repo, "run.ts"), 'import { exec } from "node:child_process";\n');
    expect(JSON.parse((await checkCommand({ action: "hook", cwd: repo }, { settings, stdin: stdin("Stop") })).output)).toMatchObject({ decision: "block" });
  });

  it("prints usage for no action and fails for an unknown one", async () => {
    expect((await checkCommand({ cwd: repo }, { settings })).output).toMatch(/factory check <action>/);
    expect((await checkCommand({ action: "nope", cwd: repo }, { settings })).code).toBe(1);
  });
});

describe("factory check input checks", () => {
  it("hook stays silent on unreadable input", async () => {
    expect(await checkCommand({ action: "hook", cwd: repo }, { settings, stdin: async () => "{not json" })).toEqual({ code: 0, output: "" });
  });

  it("mode refuses an unknown scope instead of switching globally", async () => {
    const r = await checkCommand({ action: "mode", arg: "off", cwd: repo, scope: "rpo" }, { settings });
    expect(r.code).toBe(1);
    expect((await checkCommand({ action: "mode", arg: "status", cwd: repo }, { settings })).output).toBe("Checkpoint: on (decided by default)");
  });
});

describe("factory check on a change too large to diff", () => {
  // About 40 MB of random bytes: dumped as text, git's output for it passes the 64 MB limit. Generated once.
  const noise = randomBytes(40 * 1024 * 1024);
  const message = /64 MB.*shorter range or smaller commits/;
  beforeEach(async () => {
    await writeFile(join(repo, "big.bin"), noise);
  });

  it("returns a JSON error naming the limit with --json, and plain text without it", async () => {
    const asJson = await checkCommand({ action: "assess", cwd: repo, json: true }, { settings });
    expect(asJson).toMatchObject({ code: 1, stderr: false });
    expect(JSON.parse(asJson.output)).toEqual({ error: { code: "diff_too_large", limitBytes: 67108864, message: expect.stringMatching(message) } });
    const plain = await checkCommand({ action: "assess", cwd: repo }, { settings });
    expect(plain.code).toBe(1);
    expect(plain.stderr).toBeUndefined();
    expect(plain.output).toMatch(message);
    expect(plain.output).not.toContain("{");
  });

  it("the CLI prints the JSON error on stdout and the plain one on stderr, both with exit 1", () => {
    const tsx = fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    // Node 22 prints an ExperimentalWarning for node:sqlite on stderr; the assertions check our own stderr only.
    const nodeOptions = `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim();
    const env = { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: nodeOptions };
    const run = (...flags: string[]) => spawnSync(process.execPath, [tsx, cli, "check", "assess", "--cwd", repo, ...flags], { encoding: "utf8", env });
    const asJson = run("--json");
    expect(asJson.status).toBe(1);
    expect(asJson.stderr).toBe("");
    expect(JSON.parse(asJson.stdout)).toMatchObject({ error: { code: "diff_too_large", limitBytes: 67108864 } });
    const plain = run();
    expect(plain.status).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toMatch(message);
  });
});

describe("factory check other errors", () => {
  it("stay plain text on the error stream with --json", async () => {
    const r = await checkCommand({ action: "assess", cwd: repo, committedOnly: true, json: true }, { settings });
    expect(r).toEqual({ code: 1, output: "--committed-only needs --base-ref <ref>: the commits after that ref are the change." });
  });
});
