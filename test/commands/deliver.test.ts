import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { deliverCommand } from "../../src/commands/deliver.ts";

let dir: string;
let repo: string;
let configPath: string;
let home: Record<string, string | undefined>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-deliver-"));
  home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA };
  process.env.HOME = process.env.USERPROFILE = process.env.APPDATA = dir;
  repo = join(dir, "acme-shop");
  await mkdir(join(repo, ".factory"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  configPath = join(repo, ".factory", "project.json");
});
afterEach(async () => {
  for (const [k, v] of Object.entries(home)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(dir, { recursive: true, force: true });
});

const node = (code: string) => `node -e "${code}"`;
const BUNDLE = node("require('fs').writeFileSync('app.bundle','x')");

async function writeConfig(delivery: unknown, readme = "# Shop\n\n## Run\n\n```sh\nnode app.js\n```\n") {
  const raw = JSON.parse(await readFile("examples/project.json", "utf8"));
  raw.target.repoPath = repo;
  raw.checks = { commands: [node("process.exit(0)")] };
  raw.delivery = delivery;
  await writeFile(configPath, JSON.stringify(raw));
  await writeFile(join(repo, "README.md"), readme);
}

describe("factory deliver (deliverCommand)", () => {
  it("delivers a green app, builds it and audits the run in the runs dir of the project", async () => {
    await writeConfig({
      platforms: ["web", "ios"],
      smoke: { command: node("console.log('ready')"), timeoutSeconds: 20 },
      builds: { web: { command: BUNDLE, artifacts: ["app.bundle"] } },
    });
    const r = await deliverCommand({ config: configPath });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.output).toContain("Delivery: delivered");
    expect(r.output).toContain("skipped: no build command for ios");
    expect(r.output).toContain("app.bundle");
    const runs = join(repo, ".factory", "runs");
    const files = await readdir(runs);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^delivery-.*\.jsonl$/);
    const lines = (await readFile(join(runs, files[0]!), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.step)).toEqual(["delivery:tests", "delivery:smoke", "delivery:readme", "delivery:build:ios", "delivery:build:web", "delivery"]);
    expect(JSON.stringify(lines)).toContain("app.bundle");
  });

  it("exits 1 and runs no build when the smoke command is missing, with --json output", async () => {
    await writeConfig({ platforms: ["web"], builds: { web: { command: BUNDLE, artifacts: ["app.bundle"] } } });
    const r = await deliverCommand({ config: configPath, json: true });
    expect(r.code).toBe(1);
    const out = JSON.parse(r.output);
    expect(out.status).toBe("not-ready");
    expect(JSON.stringify(out.steps)).toContain("no smoke command configured in delivery.smoke");
    await expect(readFile(join(repo, "app.bundle"))).rejects.toThrow();
  });

  it("resolves a registered project by name", async () => {
    await writeConfig({ smoke: { command: node("console.log('ready')"), timeoutSeconds: 20 } });
    const registry = new ProjectRegistry(join(dir, "projects.json"));
    await registry.add({ name: "acme", repoPath: repo, configPath });
    expect((await deliverCommand({ project: "acme" }, { registry })).code).toBe(0);
    const unknown = await deliverCommand({ project: "nope" }, { registry });
    expect(unknown).toMatchObject({ code: 1, output: "" });
    expect(unknown.stderr).toContain('Unknown project "nope"');
  });

  it("asks for a project when none is given", async () => {
    expect(await deliverCommand({})).toMatchObject({ code: 1, stderr: expect.stringContaining("needs --project") });
  });
});
