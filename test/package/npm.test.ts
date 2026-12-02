import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { npmCliScript } from "../../src/harness/update.ts";

/**
 * The npm package, checked on the real thing: what `npm pack` would publish, and an install of that tarball into a
 * throwaway prefix with every user folder (HOME, APPDATA, XDG_*, the npm cache) pointed at temp folders. Nothing is
 * published and nothing touches the real home or global prefix. Skipped only when npm is missing.
 */

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const NPM = npmCliScript(process.execPath, existsSync);
const NPX = NPM ? join(dirname(NPM), "npx-cli.js") : null;
const run = promisify(execFile);
const PKG = "@japaro79/ai-factory";

let scratch: string;
let env: NodeJS.ProcessEnv;
let tarball: string;
let prefix: string;
let packFiles: string[];

/** The environment of every child: no real home, config or cache. PATH is kept so git and node are found. */
function isolatedEnv(base: string): NodeJS.ProcessEnv {
  const home = join(base, "home");
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(npm_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_)/i.test(key)) kept[key] = value;
  return {
    ...kept,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: join(base, "tmp"),
    TEMP: join(base, "tmp"),
    TMP: join(base, "tmp"),
    npm_config_cache: join(base, "npm-cache"),
    npm_config_userconfig: join(base, "npmrc"),
    npm_config_globalconfig: join(base, "npmrc-global"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    // A missing or slow registry fails in about a minute instead of hanging.
    npm_config_fetch_timeout: "30000",
    npm_config_fetch_retries: "1",
    npm_config_fetch_retry_maxtimeout: "10000",
  };
}

const npm = (args: string[]) => run(process.execPath, [NPM!, ...args], { cwd: REPO, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const E2E = process.env.FACTORY_NPM_E2E === "1";

// Offline: builds dist/ and asks npm what it would pack. No registry is contacted.
describe.skipIf(!NPM)("the npm package contents", () => {
  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), "factory-npm-"));
    env = isolatedEnv(scratch);
    await Promise.all([mkdir(env.TMPDIR!, { recursive: true }), mkdir(env.HOME!, { recursive: true })]);
    await run(process.execPath, [join(REPO, "scripts", "build.mjs")], { cwd: REPO, env, encoding: "utf8" });
    const dry = await npm(["pack", "--dry-run", "--json", "--ignore-scripts"]);
    packFiles = (JSON.parse(dry.stdout)[0].files as { path: string }[]).map((f) => f.path.replace(/\\/g, "/"));
  }, 120_000);

  it("is named @japaro79/ai-factory, public, with a node shebang bin", async () => {
    const pkg = JSON.parse(await readFile(join(REPO, "package.json"), "utf8"));
    expect(pkg.name).toBe(PKG);
    expect(pkg.private).toBeUndefined();
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.bin).toEqual({ factory: "./dist/cli.js" });
    expect(pkg.engines).toEqual({ node: ">=22.13" });
    expect((await readFile(join(REPO, "dist", "cli.js"), "utf8")).split("\n")[0]).toBe("#!/usr/bin/env node");
  });

  it("packs the compiled code, the harness assets and the legal files", () => {
    for (const file of ["package.json", "README.md", "LICENSE", "NOTICE", "dist/cli.js", "dist/dashboard/page.html", "dist/harness/rules.js", "dist/tui/index.js", "harness/README.md", "harness/rules/build-flow.md"])
      expect(packFiles, file).toContain(file);
  });

  it("packs no tests, sources, private or development files", () => {
    const bad = packFiles.filter(
      (f) =>
        /^(test|src|flow|odd|scripts|examples|\.factory|\.github|\.claude)\//.test(f) ||
        /^(TODO\.md|CONTRIBUTING\.md|vitest\.config\.ts|tsconfig.*|package-lock\.json)$/.test(f) ||
        /\.test\.|\.map$|\.tsbuildinfo$/.test(f),
    );
    expect(bad).toEqual([]);
  });

});

// Online: installs the tarball and its dependencies from the registry (about 200 MB), so it runs only on request:
//   FACTORY_NPM_E2E=1 npx vitest run test/package
describe.skipIf(!NPM || !E2E)("the installed npm package", () => {
  beforeAll(async () => {
    prefix = join(scratch, "prefix");
    await mkdir(prefix, { recursive: true });
    const packed = await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", scratch]);
    tarball = join(scratch, JSON.parse(packed.stdout)[0].filename as string);
    await npm(["install", "-g", tarball, "--prefix", prefix, "--ignore-scripts"]);
  }, 300_000);

  afterAll(() => {
    // The scratch folder stays on purpose, so a failure can be inspected.
    if (scratch) console.info(`npm package scratch: ${scratch}`);
  });

  const installed = () => join(prefix, process.platform === "win32" ? "" : "lib", "node_modules", ...PKG.split("/"));
  const shim = () => join(prefix, process.platform === "win32" ? "factory.cmd" : join("bin", "factory"));
  const factory = (...args: string[]) => spawnSync(process.execPath, [join(installed(), "dist", "cli.js"), ...args], { env, encoding: "utf8", timeout: 120_000 });

  it("installs a factory shim and the package, with no src/", async () => {
    expect(existsSync(shim())).toBe(true);
    expect(existsSync(join(installed(), "dist", "cli.js"))).toBe(true);
    expect(existsSync(join(installed(), "src"))).toBe(false);
    expect(await readdir(join(installed(), "harness"))).toContain("rules");
  });

  it("runs factory --help from the installed package", () => {
    const r = factory("--help");
    // --help prints the usage and exits 1, as it always has (an unknown command does the same).
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Usage:");
    expect(r.stdout).toContain("setup");
  });

  it("runs factory --help through the installed shim", () => {
    const r = process.platform === "win32" ? spawnSync("cmd.exe", ["/d", "/c", shim(), "--help"], { env, encoding: "utf8" }) : spawnSync(shim(), ["--help"], { env, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Usage:");
  });

  it("runs factory setup install --dry-run with no clone and writes nothing", () => {
    const r = factory("setup", "install", "--dry-run");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/would/i);
    expect(r.stdout.replace(/\\/g, "/")).toContain(`${installed().replace(/\\/g, "/")}/dist/cli.js`);
    expect(existsSync(join(env.HOME!, ".claude"))).toBe(false);
    expect(existsSync(join(env.HOME!, ".ai-factory", "harness"))).toBe(false);
  });

  it("runs factory setup doctor and finds the package healthy", () => {
    const r = factory("setup", "doctor");
    expect(r.stdout).toMatch(/ok\s+factory\s+installed package in /);
    expect(r.stdout).not.toContain("dependencies missing");
  });

  it("runs factory update as an npm install: prints the command, exits 0", () => {
    const r = factory("update");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("npm i -g @japaro79/ai-factory@latest");
  });

  it("runs through npx from the tarball", async () => {
    const r = spawnSync(process.execPath, [NPX!, "--yes", `file:${tarball}`, "--help"], {
      cwd: scratch,
      env: { ...env, PATH: [dirname(process.execPath), env.PATH ?? ""].join(delimiter) },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 280_000,
    });
    expect(r.stdout).toContain("Usage:");
    expect(r.status).toBe(1);
  }, 300_000);
});
