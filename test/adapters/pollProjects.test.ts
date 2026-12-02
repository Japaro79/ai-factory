import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const tsx = createRequire(import.meta.url).resolve("tsx/cli");

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "factory-poll-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A project config from the shipped example, with a codex reviewer when asked. */
async function project(name: string, codex: boolean, optIn = true, edit: (raw: any) => void = () => {}) {
  const raw = JSON.parse(await readFile(join(repo, "examples", "project.json"), "utf8"));
  raw.target.repoPath = join(home, name);
  raw.reviewers.security = codex ? { provider: "codex", effort: "high", ...(optIn ? { allowUnconfinedReads: true } : {}) } : raw.reviewers.security;
  edit(raw);
  await mkdir(join(home, name), { recursive: true });
  const configPath = join(home, `${name}.json`);
  await writeFile(configPath, JSON.stringify(raw));
  return { name, repoPath: join(home, name), configPath, addedAt: "2026-01-01T00:00:00.000Z" };
}

describe("factory poll over several projects", () => {
  it("skips a project whose codex is missing, reports it, runs the next project and exits 1", async () => {
    const empty = join(home, "empty-path");
    await mkdir(empty);
    const projects = [await project("alpha", true), await project("beta", false)];
    await mkdir(join(home, ".ai-factory"), { recursive: true });
    await writeFile(join(home, ".ai-factory", "projects.json"), JSON.stringify({ projects }));
    // Never the real home or PATH: no codex and no gh can be found, so nothing real runs.
    const r = spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), "poll"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: empty, Path: empty },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.stdout).toContain("— alpha");
    expect(r.stdout).toContain("— beta");
    expect(r.stderr).toContain("alpha: codex is configured for reviewers.security but is not on PATH; install it (npm i -g @openai/codex) or remove the setting");
    // beta was reached: it fails on its own (no gh on this PATH), not because alpha stopped the poll.
    expect(r.stderr).not.toContain("beta: codex");
    expect(r.status).toBe(1);
  }, 90_000);

  it("skips a project whose codex role did not opt in to unconfined reads and still runs the next one", async () => {
    const empty = join(home, "empty-path");
    await mkdir(empty);
    const projects = [await project("alpha", true, false), await project("beta", false)];
    await mkdir(join(home, ".ai-factory"), { recursive: true });
    await writeFile(join(home, ".ai-factory", "projects.json"), JSON.stringify({ projects }));
    const r = spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), "poll"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: empty, Path: empty },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.stdout).toContain("— beta");
    expect(r.stderr).toContain('alpha: reviewers.security runs on codex, which can read any file of your user');
    expect(r.stderr).toContain('set "allowUnconfinedReads": true on reviewers.security');
    expect(r.status).toBe(1);
  }, 90_000);

  const cases: [string, boolean, (raw: any) => void, string][] = [
    ["codex maxTurns with the opt-in", true, (raw) => (raw.reviewers.security.maxTurns = 20), "alpha: codex has no maxTurns setting; remove maxTurns from reviewers.security"],
    ["codex maxTurns without the opt-in", false, (raw) => (raw.reviewers.security.maxTurns = 20), "alpha: codex has no maxTurns setting; remove maxTurns from reviewers.security"],
    ["allowUnconfinedReads on a Claude role", true, (raw) => (raw.reviewers.ux.allowUnconfinedReads = true), "alpha: allowUnconfinedReads is supported on codex roles only; remove it from reviewers.ux"],
  ];
  for (const [name, optIn, edit, message] of cases) {
    it(`skips a project with ${name} and still runs the next one`, async () => {
      const empty = join(home, "empty-path");
      await mkdir(empty);
      const projects = [await project("alpha", name.startsWith("codex"), optIn, edit), await project("beta", false)];
      await mkdir(join(home, ".ai-factory"), { recursive: true });
      await writeFile(join(home, ".ai-factory", "projects.json"), JSON.stringify({ projects }));
      const r = spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), "poll"], {
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: empty, Path: empty },
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(r.stdout).toContain("— beta");
      expect(r.stderr).toContain(message);
      expect(r.status).toBe(1);
    }, 90_000);
  }

  for (const role of ["builder", "specWriter"]) {
    it(`stops the whole poll at a project with codex on ${role} and runs no later project`, async () => {
      const empty = join(home, "empty-path");
      await mkdir(empty);
      const projects = [await project("alpha", false, true, (raw) => (raw[role] = { provider: "codex", model: "x" })), await project("beta", false)];
      await mkdir(join(home, ".ai-factory"), { recursive: true });
      await writeFile(join(home, ".ai-factory", "projects.json"), JSON.stringify({ projects }));
      const r = spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), "poll"], {
        env: { ...process.env, HOME: home, USERPROFILE: home, PATH: empty, Path: empty },
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(r.stdout).toContain("— alpha");
      expect(r.stdout).not.toContain("— beta");
      expect(r.stderr).toContain(`codex is supported for reviewers and the lesson writer only (issue #26); set provider to "claude" for ${role}`);
      expect(r.stderr).not.toContain("is not on PATH");
      expect(r.status).not.toBe(0);
    }, 90_000);
  }

  it("runs every project of a valid multi-project poll", async () => {
    // A fake gh: a copy of node that, through a preload, prints no issues and exits. Never the real gh or PATH.
    const fake = join(home, "fake-gh");
    await mkdir(fake);
    await copyFile(process.execPath, join(fake, process.platform === "win32" ? "gh.exe" : "gh"));
    const preload = join(home, "fake-gh.cjs");
    await writeFile(preload, 'if (require("node:path").basename(process.execPath).toLowerCase().startsWith("gh")) { console.log("[]"); process.exit(0); }\n');
    const projects = [await project("alpha", false), await project("beta", false)];
    await mkdir(join(home, ".ai-factory"), { recursive: true });
    await writeFile(join(home, ".ai-factory", "projects.json"), JSON.stringify({ projects }));
    const r = spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), "poll"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: fake, Path: fake, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.stdout).toContain("— alpha");
    expect(r.stdout).toContain("— beta");
  }, 90_000);
});
