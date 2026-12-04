import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GhRepoHost } from "../../src/adapters/ghRepoHost.ts";
import { GitCli } from "../../src/adapters/gitRepo.ts";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { JsonPlanStore } from "../../src/adapters/planStore.ts";
import { FsProjectFiles } from "../../src/adapters/projectFiles.ts";
import { projectConfigBuilder } from "../../src/adapters/projectInit.ts";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { approvePlan, startPlan } from "../../src/application/planSession.ts";
import type { Planner } from "../../src/application/ports.ts";
import { JsonBuildStatusStore } from "../../src/adapters/buildStatusStore.ts";
import type { BuildStatus } from "../../src/application/ports.ts";
import type { PhaseRunResult } from "../../src/application/phaseRunner.ts";
import { createCommand, type CreateArgs, type CreateCommandDeps } from "../../src/commands/create.ts";
import { approve } from "../../src/domain/plan.ts";
import { loadConfig } from "../../src/config.ts";

let dir: string;
let savedEnv: NodeJS.ProcessEnv;
const gitLog = (cwd: string) => spawnSync("git", ["log", "--format=%s"], { cwd, encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-create-"));
  savedEnv = { ...process.env };
  // A stub `gh` first on PATH records its arguments; the real gh is never reached. Nothing touches the real home.
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh-stub.cjs"), 'require("node:fs").appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log("https://github.com/acme/stub-repo");\n');
  if (process.platform === "win32") await writeFile(join(bin, "gh.cmd"), `@"${process.execPath}" "%~dp0gh-stub.cjs" %*\r\n`);
  else {
    await writeFile(join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh-stub.cjs" "$@"\n`);
    await chmod(join(bin, "gh"), 0o755);
  }
  const home = join(dir, "home");
  Object.assign(process.env, {
    PATH: `${bin}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local"),
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    FAKE_GH_LOG: join(dir, "gh.log"),
  });
});
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  await rm(dir, { recursive: true, force: true });
});

const store = () => new JsonPlanStore(join(dir, "plans"));
const registryFile = () => join(dir, "projects.json");
const parent = () => join(dir, "projects");

async function approvedPlan(platform: "pc" | "mobile" = "pc", planner: Planner = new OfflinePlanner()): Promise<string> {
  const record = await startPlan({ idea: "a shop for acme", platform }, { planner, store: store() });
  await approvePlan({ id: record.id }, { store: store() });
  return record.id;
}
const run = (args: Partial<CreateArgs>, extra: Partial<CreateCommandDeps> = {}) =>
  createCommand(
    { name: "acme-shop", parent: parent(), owner: "acme", dryRun: false, json: false, runPhases: false, ...args },
    { plans: store(), files: new FsProjectFiles(), git: new GitCli(), host: new GhRepoHost(), catalog: new ProjectRegistry(registryFile()), config: projectConfigBuilder, ...extra },
  );
const builds = () => new JsonBuildStatusStore(join(dir, "plans"));
const ghCalls = async () =>
  (await readFile(process.env.FAKE_GH_LOG!, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);

describe("factory create (real adapters, temp dirs, stub gh)", () => {
  it("creates the project with one commit, a valid project.json, a registry entry and every plan version", async () => {
    const id = await approvedPlan("pc");
    const r = await run({ id, dryRun: true });
    expect([r.code, r.stderr]).toEqual([0, false]);
    const proj = join(parent(), "acme-shop");
    expect(r.output).toContain(`Created ${proj}`);
    expect(gitLog(proj)).toEqual(["chore: scaffold acme-shop from approved plan v1"]);
    const config = await loadConfig(join(proj, ".factory", "project.json"));
    expect(config.target.githubRepo).toBe("acme/acme-shop");
    expect("delivery" in config).toBe(false);
    expect(await readdir(join(proj, "docs", "plan"))).toEqual(["v1.md"]);
    expect(await readdir(join(proj, "docs", "specs"))).toEqual(["phase-p1.md", "phase-p2.md"]);
    expect(await readFile(join(proj, "README.md"), "utf8")).toMatch(/## Run\n\n```/);
    const registry = await new ProjectRegistry(registryFile()).list();
    expect(registry.map((p) => [p.name, p.repoPath])).toEqual([["acme-shop", proj]]);
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: proj, encoding: "utf8" }).stdout).toBe("");
  });

  it("refuses a registered name before writing anything", async () => {
    const id = await approvedPlan();
    expect((await run({ id, dryRun: true })).code).toBe(0);
    const other = join(dir, "other");
    const r = await run({ id, parent: other, dryRun: true });
    expect(r.code).toBe(1);
    expect(r.output).toContain('project name "acme-shop" is already used');
    expect(existsSync(join(other, "acme-shop"))).toBe(false);
  });

  it("never calls gh on a dry run, and calls it with a private repo create otherwise", async () => {
    const id = await approvedPlan();
    await run({ id, dryRun: true });
    expect(await ghCalls()).toEqual([]);
    const r = await run({ id, name: "acme-live", owner: "acme" });
    expect(r.output).toContain("Private repository: https://github.com/acme/stub-repo");
    const [call] = await ghCalls();
    expect(call!.slice(0, 3)).toEqual(["repo", "create", "acme/acme-live"]);
    expect(call).toEqual(expect.arrayContaining(["--private", "--push", "--source"]));
    expect(call).not.toContain("--public");
    expect((await new ProjectRegistry(registryFile()).list()).map((p) => p.name).sort()).toEqual(["acme-live", "acme-shop"]);
  });

  it("refuses a draft plan, a non-empty folder, a bad name and missing arguments, writing nothing", async () => {
    const draft = await startPlan({ idea: "a draft", platform: "pc" }, { planner: new OfflinePlanner(), store: store() });
    const id = await approvedPlan();
    await mkdir(join(parent(), "acme-shop"), { recursive: true });
    await writeFile(join(parent(), "acme-shop", "keep.txt"), "mine");
    const cases: [Partial<CreateArgs>, string][] = [
      [{ id: draft.id, name: "acme-draft" }, "is not approved yet"],
      [{ id }, "already exists and is not empty"],
      [{ id, name: "Acme_Shop" }, 'Invalid project name "Acme_Shop"'],
      [{ id, parent: undefined }, "create needs --parent <dir>"],
      [{ id, name: undefined }, "create needs --name <name>"],
      [{ id: undefined }, "create needs a plan id"],
    ];
    for (const [args, message] of cases) {
      const r = await run(args);
      expect([r.code, r.stderr, r.output.includes(message)], message).toEqual([1, true, true]);
    }
    expect(await readdir(parent())).toEqual(["acme-shop"]);
    expect(await readdir(join(parent(), "acme-shop"))).toEqual(["keep.txt"]);
    expect(await new ProjectRegistry(registryFile()).list()).toEqual([]);
    expect(await ghCalls()).toEqual([]);
  });

  it("scaffolds a mobile plan as Expo and an unknown stack as README plus .gitignore without registering", async () => {
    const mobile = await approvedPlan("mobile");
    await run({ id: mobile, dryRun: true, name: "acme-phone" });
    expect(await readdir(join(parent(), "acme-phone"))).toEqual(expect.arrayContaining(["App.tsx", "app.json", "package.json"]));

    const odd: Planner = {
      propose: async (i) => {
        const base = (await new OfflinePlanner().propose(i)).output;
        return { output: { ...base, stack: { name: "Go + Fyne", reason: "Native." } }, costUsd: 0, model: "stub" };
      },
      revise: async () => {
        throw new Error("unused");
      },
    };
    // Approval now refuses a stack with no template (#110); a plan approved before that is stored as approved directly.
    const draft = await startPlan({ idea: "a shop for acme", platform: "pc" }, { planner: odd, store: store() });
    await store().save(approve(draft));
    const id = draft.id;
    const r = await run({ id, dryRun: true, name: "acme-go", json: true });
    expect(JSON.parse(r.output)).toMatchObject({ registered: false });
    expect((await readdir(join(parent(), "acme-go"))).sort()).toEqual([".factory", ".git", ".gitignore", "README.md", "docs"]);
    expect((await new ProjectRegistry(registryFile()).list()).map((p) => p.name)).toEqual(["acme-phone"]);
  });
});

describe("factory create --run-phases", () => {
  const phaseResult = (status: PhaseRunResult["status"]): PhaseRunResult => ({
    status,
    state: {
      planId: "x",
      planVersion: 1,
      phases: [
        { id: "p1", title: "One", status: "merged", prUrl: "https://github.com/acme/acme-shop/pull/1", updatedAt: "t" },
        { id: "p2", title: "Two", status: status === "done" ? "merged" : "waiting-human", reason: "high risk", updatedAt: "t" },
      ],
    },
  });

  it("creates the project, then runs its phases in the same process and records every step in build.json", async () => {
    const id = await approvedPlan();
    const seen: unknown[] = [];
    const r = await run({ id, runPhases: true }, {
      build: builds(),
      runPhases: async (info) => {
        seen.push(info, (await builds().load(id))?.status);
        return phaseResult("done");
      },
    });
    const proj = join(parent(), "acme-shop");
    expect([r.code, r.stderr]).toEqual([0, false]);
    expect(seen).toEqual([{ planId: id, name: "acme-shop", dir: proj }, "building-phases"]);
    expect(r.output).toContain(`Created ${proj}`);
    expect(r.output).toContain("Private repository: https://github.com/acme/stub-repo");
    expect(r.output).toContain("p1  merged  https://github.com/acme/acme-shop/pull/1");
    expect(r.output).toContain("All phases are done.");
    expect(await builds().load(id)).toMatchObject({ status: "done", project: "acme-shop", dir: proj, repoUrl: "https://github.com/acme/stub-repo", pid: process.pid });
    expect((await builds().load(id))?.error).toBeUndefined();
    expect((await new ProjectRegistry(registryFile()).list()).map((p) => p.name)).toEqual(["acme-shop"]);
  });

  it("stops with exit 1 and a waiting-human record when a phase needs a human", async () => {
    const id = await approvedPlan();
    const r = await run({ id, runPhases: true }, { build: builds(), runPhases: async () => phaseResult("waiting-human") });
    expect([r.code, r.stderr]).toEqual([1, false]);
    expect(r.output).toContain("p2  waiting-human");
    expect(r.output).toContain("factory phases resolve --project acme-shop --phase p2");
    expect(await builds().load(id)).toMatchObject({ status: "waiting-human", project: "acme-shop" });
  });

  it("records a failed phase run with its error and exits 1", async () => {
    const id = await approvedPlan();
    const r = await run({ id, runPhases: true }, { build: builds(), runPhases: async () => Promise.reject(new Error("agents are not signed in")) });
    expect([r.code, r.stderr, r.output.includes("agents are not signed in")]).toEqual([1, true, true]);
    expect(await builds().load(id)).toMatchObject({ status: "failed", error: "agents are not signed in", project: "acme-shop" });
  });

  it("refuses --dry-run with --run-phases before writing anything", async () => {
    const id = await approvedPlan();
    let called = false;
    const r = await run({ id, runPhases: true, dryRun: true }, { build: builds(), runPhases: async () => ((called = true), phaseResult("done")) });
    expect([r.code, r.stderr]).toEqual([1, true]);
    expect(r.output).toContain("--run-phases cannot be used with --dry-run");
    expect(called).toBe(false);
    expect(existsSync(parent())).toBe(false);
    expect(await builds().load(id)).toBeUndefined();
    expect(await new ProjectRegistry(registryFile()).list()).toEqual([]);
  });

  it("records a failed creation (a draft plan) and never runs phases", async () => {
    const draft = await startPlan({ idea: "a draft", platform: "pc" }, { planner: new OfflinePlanner(), store: store() });
    let called = false;
    const r = await run({ id: draft.id, runPhases: true }, { build: builds(), runPhases: async () => ((called = true), phaseResult("done")) });
    expect([r.code, r.stderr, r.output.includes("is not approved yet")]).toEqual([1, true, true]);
    expect(called).toBe(false);
    expect(await builds().load(draft.id)).toMatchObject({ status: "failed", error: expect.stringContaining("is not approved yet") });
  });

  it("fails clearly after creation when the stack has no template, without running phases", async () => {
    const odd: Planner = {
      propose: async (i) => ({ output: { ...(await new OfflinePlanner().propose(i)).output, stack: { name: "Go + Fyne", reason: "Native." } }, costUsd: 0, model: "stub" }),
      revise: async () => {
        throw new Error("unused");
      },
    };
    // Stored as approved directly: approval may refuse a stack with no template (#110), but older approved plans exist.
    const draft = await startPlan({ idea: "a shop for acme", platform: "pc" }, { planner: odd, store: store() });
    await store().save(approve(draft));
    const id = draft.id;
    let called = false;
    const r = await run({ id, runPhases: true, name: "acme-go" }, { build: builds(), runPhases: async () => ((called = true), phaseResult("done")) });
    expect([r.code, r.stderr]).toEqual([1, true]);
    expect(r.output).toContain("is not registered");
    expect(r.output).toContain("cannot build its phases");
    expect(called).toBe(false);
    expect(existsSync(join(parent(), "acme-go"))).toBe(true);
    expect(await builds().load(id)).toMatchObject({ status: "failed", dir: join(parent(), "acme-go"), error: expect.stringContaining("is not registered") });
  });

  it("without --run-phases creates exactly as before: no build.json and no phases", async () => {
    const id = await approvedPlan();
    let called = false;
    const r = await run({ id, dryRun: true }, { build: builds(), runPhases: async () => ((called = true), phaseResult("done")) });
    expect(r.code).toBe(0);
    expect(called).toBe(false);
    expect(await builds().load(id)).toBeUndefined();
  });
  describe("while another build of the plan is recorded", () => {
    const at = new Date().toISOString();
    const record = (over: Partial<BuildStatus>): BuildStatus => ({ status: "building-phases", project: "other", pid: process.ppid, startedAt: at, updatedAt: at, ...over });
    const buildJson = (id: string) => readFile(join(dir, "plans", id, "build.json"), "utf8");

    it("refuses a create while a live foreign process owns the record, and leaves the record and the disk untouched", async () => {
      const id = await approvedPlan();
      await builds().save(id, record({}));
      const before = await buildJson(id);
      const r = await run({ id }, { build: builds() });
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(true);
      expect(r.output).toBe(`A build of plan ${id} is already running (process ${process.ppid}). Wait for it to finish, or stop that process, before running create again. Nothing was written.`);
      expect(await buildJson(id)).toBe(before);
      expect(existsSync(join(parent(), "acme-shop"))).toBe(false);
    });

    it("lets the create started by the panel run: its start record has no process yet", async () => {
      const id = await approvedPlan();
      await builds().save(id, record({ status: "starting", pid: undefined }));
      const r = await run({ id, runPhases: true }, { build: builds(), runPhases: async () => phaseResult("done") });
      expect(r.code).toBe(0);
      expect(await builds().load(id)).toMatchObject({ status: "done", project: "acme-shop", pid: process.pid });
    });

    it("lets a create run again over the record of its own process", async () => {
      const id = await approvedPlan();
      await builds().save(id, record({ pid: process.pid }));
      expect((await run({ id }, { build: builds() })).code).toBe(0);
    });

    it("is not blocked by a finished build", async () => {
      const id = await approvedPlan();
      await builds().save(id, record({ status: "done" }));
      expect((await run({ id }, { build: builds() })).code).toBe(0);
    });

    it("is not blocked by a build whose process is gone", async () => {
      const id = await approvedPlan();
      const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
      await builds().save(id, record({ pid: dead }));
      expect((await run({ id }, { build: builds() })).code).toBe(0);
    });
  });
});

describe("factory create (real CLI, offline)", () => {
  const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
  const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
  // Node 22 prints an ExperimentalWarning for node:sqlite on stderr; the assertions check our own stderr only.
  // Built per call: beforeEach points HOME and PATH at the temp folder and the stub gh.
  const env = () => ({ ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim() });
  const cli = (args: string[]) => spawnSync(process.execPath, [TSX_CLI, CLI, ...args], { env: env(), encoding: "utf8" });

  it("creates from the CLI with --dry-run, rejects options it does not honor, and leaves sibling commands alone", { timeout: 180_000 }, () => {
    const created = cli(["plan", "new", "--platform", "pc", "--text", "a notes app", "--dry-run"]);
    const id = /^Plan (\S+)  v1/.exec(created.stdout)![1]!;
    expect(cli(["plan", "approve", id]).status).toBe(0);
    const made = cli(["create", id, "--name", "acme-notes", "--parent", parent(), "--owner", "acme", "--dry-run"]);
    expect([made.status, made.stderr]).toEqual([0, ""]);
    expect(made.stdout).toContain("Dry run: no GitHub repository was created.");
    expect(gitLog(join(parent(), "acme-notes"))).toHaveLength(1);
    expect(cli(["projects"]).stdout).toContain("acme-notes");
    const refused = cli(["create", id, "--name", "x", "--parent", parent(), "--issue", "3"]);
    expect([refused.status, refused.stderr.trim()]).toEqual([1, "create does not support --issue"]);
    // Existing behavior: the new --parent option is rejected by commands that do not honor it.
    expect(cli(["plan", "list", "--parent", "x"]).stderr.trim()).toBe("plan does not support --parent");
    expect(cli(["plan", "list"]).stdout).toContain(id);
    // --run-phases is honored by create only, and refused with --dry-run before anything is written.
    const both = cli(["create", id, "--name", "acme-both", "--parent", parent(), "--owner", "acme", "--dry-run", "--run-phases"]);
    expect([both.status, both.stderr.trim()]).toEqual([1, expect.stringContaining("--run-phases cannot be used with --dry-run")]);
    expect(existsSync(join(parent(), "acme-both"))).toBe(false);
    expect(cli(["plan", "list", "--run-phases"]).stderr.trim()).toBe("plan does not support --run-phases");
  });
});
