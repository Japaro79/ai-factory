import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { JsonPlanStore } from "../../src/adapters/planStore.ts";
import { planCommand, type PlanArgs, type PlanCommandDeps } from "../../src/commands/plan.ts";

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "factory-plancmd-"))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const used: unknown[] = [];
const deps = (): PlanCommandDeps => ({
  store: new JsonPlanStore(join(dir, "plans")),
  planner: (opts) => {
    used.push(opts);
    return new OfflinePlanner();
  },
});
const run = (args: Partial<PlanArgs> & { action?: string }) => planCommand({ dryRun: true, json: false, ...args }, deps());

describe("factory plan (command module)", () => {
  it("plans, revises, approves, shows and lists end to end with temp storage", async () => {
    const created = await run({ action: "new", platform: "pc", text: "a todo list app for a small team" });
    expect([created.code, created.stderr]).toEqual([0, false]);
    const id = /^Plan (\S+)  v1  \(draft\)/.exec(created.output)?.[1];
    expect(id).toBeTruthy();
    expect(created.output).toContain("TypeScript + Electron");

    const revised = await run({ action: "revise", id, text: "add reminders" });
    expect(revised.output).toContain("v2  (draft)");
    expect(revised.output).toContain("Feedback: add reminders");

    expect((await run({ action: "show", id, version: "1" })).output).not.toContain("add reminders");
    expect((await run({ action: "show", id })).output).toContain("add reminders");
    expect(JSON.parse((await run({ action: "show", id, json: true })).output)).toMatchObject({ id, version: 2, status: "draft" });

    expect(await run({ action: "approve", id, version: "1" })).toEqual({ code: 0, output: `Plan ${id} approved (v1).`, stderr: false });
    expect((await run({ action: "list" })).output).toMatch(/pc\s+approved\s+2 version\(s\)/);
    expect(JSON.parse((await run({ action: "list", json: true })).output)).toEqual([{ id, platform: "pc", status: "approved", versions: 2, approvedVersion: 1 }]);
    expect((await readdir(join(dir, "plans", id!))).sort()).toEqual(["plan.json", "v1.md", "v2.md"]);

    const late = await run({ action: "revise", id, text: "more" });
    expect([late.code, late.stderr, late.output]).toEqual([1, true, `Plan ${id} is already approved; it cannot be revised.`]);
  });

  it("passes the default planner model and effort, or the given ones (S9)", async () => {
    used.length = 0;
    await run({ action: "new", platform: "mobile", text: "an app" });
    await run({ action: "new", platform: "both", text: "an app", model: "m-x", effort: "max" });
    expect(used).toEqual([
      { dryRun: true, model: "claude-opus-5-5", effort: "high" },
      { dryRun: true, model: "m-x", effort: "max" },
    ]);
  });

  it("rejects bad input with a clear message and exit 1, storing nothing", async () => {
    const cases: [Partial<PlanArgs>, string][] = [
      [{ action: "new", text: "x" }, "plan new needs --platform <pc|mobile|both>."],
      [{ action: "new", platform: "web", text: "x" }, 'plan new needs --platform <pc|mobile|both>, got "web".'],
      [{ action: "new", platform: "pc", text: "   " }, 'plan new needs --text "<idea>" (not empty).'],
      [{ action: "revise", text: "x" }, "plan revise needs a plan id."],
      [{ action: "revise", id: "nope", text: " " }, 'plan revise needs --text "<feedback>" (not empty).'],
      [{ action: "revise", id: "nope", text: "x" }, 'Unknown plan "nope".'],
      [{ action: "show", id: "nope" }, 'Unknown plan "nope".'],
      [{ action: "approve", id: "nope", version: "0" }, '--version must be a positive whole number, got "0".'],
      [{ action: "show", id: "nope", version: "abc" }, "--version must be"],
      [{ action: "list", version: "1" }, "plan list does not take --version."],
      [{ action: "new", platform: "pc", text: "x", effort: "huge" }, "--effort must be one of low, medium, high, xhigh, max."],
      [{ action: "bogus" }, 'plan needs "new", "revise", "approve", "show" or "list".'],
      [{}, 'plan needs "new"'],
    ];
    for (const [args, message] of cases) {
      const r = await run(args);
      expect([r.code, r.stderr, r.output.includes(message)]).toEqual([1, true, true]);
    }
    expect(await readdir(dir)).toEqual([]);
    const missing = await run({ action: "show", id: "p", version: undefined });
    expect(missing.code).toBe(1);
  });

  it("reports an unknown version and an empty list", async () => {
    expect((await run({ action: "list" })).output).toContain("No plans yet.");
    const created = await run({ action: "new", platform: "pc", text: "an app" });
    const id = /^Plan (\S+)/.exec(created.output)![1]!;
    expect(await run({ action: "show", id, version: "7" })).toEqual({ code: 1, output: `Plan ${id} has no version 7.`, stderr: true });
    expect((await run({ action: "approve", id, version: "7" })).output).toBe(`Plan ${id} has no version 7.`);
  });
});

describe("factory plan (real CLI, offline)", () => {
  const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
  const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  const cli = (args: string[]) => {
    const home = join(dir, "home");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local"),
      // Node 22 prints an ExperimentalWarning for node:sqlite on stderr; the assertions check our own stderr only.
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim() };
    return spawnSync(process.execPath, [TSX_CLI, CLI, ...args], { env, encoding: "utf8" });
  };

  it("runs the dry-run flow through factory, reads --version N for plan only, and keeps -v and --version", { timeout: 120_000 }, () => {
    const created = cli(["plan", "new", "--platform", "pc", "--text", "a todo list app for a small team", "--dry-run"]);
    expect([created.status, created.stderr]).toEqual([0, ""]);
    const id = /^Plan (\S+)  v1/.exec(created.stdout)![1]!;
    expect(cli(["plan", "revise", id, "--text", "add reminders", "--dry-run"]).stdout).toContain("v2");
    expect(cli(["plan", "show", id, "--version", "1"]).stdout).toContain("v1  (draft)");
    expect(cli(["plan", "approve", id, "--version", "2"]).stdout.trim()).toBe(`Plan ${id} approved (v2).`);
    expect(cli(["plan", "list"]).stdout).toContain(id);
    const refused = cli(["plan", "list", "--issue", "3"]);
    expect([refused.status, refused.stderr.trim()]).toEqual([1, "plan does not support --issue"]);
    // Existing behavior of the shared option parser: --version still prints the version, only on its own.
    const version = cli(["--version"]);
    expect([version.status, /^\d+\.\d+\.\d+/.test(version.stdout)]).toEqual([0, true]);
    expect(cli(["projects", "--version"]).stderr).toContain("must be the only argument");
  });
});
