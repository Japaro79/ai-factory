import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { factoryCommand, isPackagedHome } from "../../src/harness/install.ts";
import { launcherFiles } from "../../src/harness/launcher.ts";
import { runDoctor } from "../../src/harness/doctor.ts";
import { isNpmInstall, runUpdate, UPDATE_COMMAND, type ExecResult } from "../../src/harness/update.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-packaged-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A folder shaped like the installed npm package: compiled code, no src/. */
async function packagedHome(): Promise<string> {
  const home = join(root, "pkg");
  await mkdir(join(home, "dist"), { recursive: true });
  await writeFile(join(home, "dist", "cli.js"), "");
  return home;
}
/** A folder shaped like a checkout: src/ and tsx; dist/ may exist from a local build. */
async function checkoutHome(withDist: boolean): Promise<string> {
  const home = join(root, "checkout");
  await mkdir(join(home, "src"), { recursive: true });
  await writeFile(join(home, "src", "cli.ts"), "");
  await mkdir(join(home, "node_modules", "tsx", "dist"), { recursive: true });
  await writeFile(join(home, "node_modules", "tsx", "dist", "cli.mjs"), "");
  if (withDist) {
    await mkdir(join(home, "dist"), { recursive: true });
    await writeFile(join(home, "dist", "cli.js"), "");
  }
  return home;
}

describe("the factory command of an installed package", () => {
  it("runs the compiled CLI with node, with no tsx", async () => {
    const home = await packagedHome();
    const slashed = home.split("\\").join("/");
    expect(isPackagedHome(home)).toBe(true);
    expect(factoryCommand(home)).toEqual(["node", `${slashed}/dist/cli.js`]);
  });

  it("keeps the tsx command for a checkout, even one with a local dist/", async () => {
    for (const withDist of [false, true]) {
      const home = await checkoutHome(withDist);
      const slashed = home.split("\\").join("/");
      expect(isPackagedHome(home)).toBe(false);
      expect(factoryCommand(home)).toEqual(["node", `${slashed}/node_modules/tsx/dist/cli.mjs`, "--tsconfig", `${slashed}/tsconfig.json`, `${slashed}/src/cli.ts`]);
    }
  });

  it("keeps the tsx command for a folder that does not exist", () => {
    expect(factoryCommand("/nowhere/factory")).toEqual(["node", "/nowhere/factory/node_modules/tsx/dist/cli.mjs", "--tsconfig", "/nowhere/factory/tsconfig.json", "/nowhere/factory/src/cli.ts"]);
  });

  it("is what the launcher runs: node plus the compiled CLI", async () => {
    const home = await packagedHome();
    const slashed = home.split("\\").join("/");
    const files = launcherFiles(home, "win32");
    const sh = files.find((f) => f.name === "factory")!.content;
    const mjs = files.find((f) => f.name === "factory-launcher.mjs")!.content;
    expect(sh).toContain(`exec "$n" '${slashed}/dist/cli.js' "$@"`);
    expect(sh).not.toContain("tsx");
    expect(mjs).toContain(`spawnSync(process.execPath, [${JSON.stringify(`${slashed}/dist/cli.js`)}, ...process.argv.slice(2)]`);
    expect(mjs).not.toContain("tsx");
  });

  it("keeps the checkout launcher byte for byte", () => {
    const sh = launcherFiles("/opt/f", "linux")[0]!.content;
    expect(sh).toContain(`exec "$n" '/opt/f/node_modules/tsx/dist/cli.mjs' '--tsconfig' '/opt/f/tsconfig.json' '/opt/f/src/cli.ts' "$@"`);
    const mjs = launcherFiles("/opt/f", "win32").find((f) => f.name === "factory-launcher.mjs")!.content;
    expect(mjs).toContain(`spawnSync(process.execPath, ["/opt/f/node_modules/tsx/dist/cli.mjs", "--tsconfig", "/opt/f/tsconfig.json", "/opt/f/src/cli.ts", ...process.argv.slice(2)]`);
  });
});

describe("doctor on an installed package", () => {
  const doctor = async (factoryHome: string) => {
    const lines: string[] = [];
    await runDoctor({
      home: join(root, "home"),
      factoryHome,
      notesFile: join(root, "notes.db"),
      nodeVersion: process.version,
      agentList: "codex",
      hasCommand: async () => true,
      json: false,
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
    });
    return lines.join("\n");
  };

  it("finds the compiled CLI instead of asking for tsx", async () => {
    const home = await packagedHome();
    const text = await doctor(home);
    expect(text).toMatch(/ok\s+factory\s+installed package in /);
    expect(text).not.toContain("dependencies missing");
  });

  it("still demands tsx for a checkout", async () => {
    const text = await doctor(join(root, "empty"));
    expect(text).toMatch(/fail\s+factory\s+dependencies missing: run npm install in /);
  });
});

describe("factory update of an npm install", () => {
  const fake = () => {
    const calls: string[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const run = {
      factoryHome: "/pkg",
      execPath: "/opt/node/bin/node",
      check: false,
      npmInstall: true,
      exec: async (cmd: string, args: string[]): Promise<ExecResult> => {
        calls.push([cmd, ...args].join(" "));
        return { code: 0, stdout: "", stderr: "" };
      },
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
    };
    return { run, calls, out, err };
  };

  it("prints the update command, runs nothing and exits 0", async () => {
    const { run, calls, out, err } = fake();
    expect(UPDATE_COMMAND).toBe("npm i -g @japaro79/ai-factory@latest");
    expect(await runUpdate(run)).toBe(0);
    expect(calls).toEqual([]);
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain(UPDATE_COMMAND);
  });

  it("names the pnpm and bun equivalents in one line", async () => {
    const { run, out } = fake();
    await runUpdate(run);
    const text = out.join("\n");
    expect(text).toContain("pnpm add -g @japaro79/ai-factory@latest");
    expect(text).toContain("bun add -g @japaro79/ai-factory@latest");
    expect(text.split("\n").filter((l) => l.includes("pnpm"))).toHaveLength(1);
  });

  it("does the same for --check", async () => {
    const { run, calls, out } = fake();
    expect(await runUpdate({ ...run, check: true })).toBe(0);
    expect(calls).toEqual([]);
    expect(out.join("\n")).toContain(UPDATE_COMMAND);
  });

  it("takes the npm path only for a package with no .git", async () => {
    const home = await packagedHome();
    expect(isNpmInstall(home)).toBe(true);
    // A packaged-looking folder that is a git checkout (a local build of dist/ without src/) keeps the git path.
    await mkdir(join(home, ".git"));
    expect(isNpmInstall(home)).toBe(false);
    expect(isNpmInstall(await checkoutHome(true))).toBe(false);
  });

  it("leaves a git checkout alone: it still fetches first", async () => {
    const { run, calls } = fake();
    await runUpdate({ ...run, npmInstall: false });
    expect(calls[0]).toBe("git fetch --quiet origin main");
  });
});
