import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let root: string;
let home: string;
let emptyBin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-restore-ids-"));
  home = join(root, "home");
  emptyBin = join(root, "bin");
  await mkdir(home);
  await mkdir(emptyBin);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const repo = resolve(__dirname, "..", "..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
/** Runs the real CLI against the temp home only: never the real home, and an empty PATH folder for external tools. */
function cli(...args: string[]) {
  expect(resolve(home)).not.toBe(resolve(homedir()));
  return spawnSync(process.execPath, [tsx, join(repo, "src", "cli.ts"), ...args], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      PATH: emptyBin,
      Path: emptyBin,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim(),
    },
    encoding: "utf8",
  });
}

/** Every file under the home with its content, to prove a run changed nothing. */
async function snapshot(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else files[relative(home, full).replace(new RegExp(String.fromCharCode(92, 92), "g"), "/")] = await readFile(full, "utf8");
    }
  };
  await walk(home);
  return files;
}

/** Installs two agents and returns their backup ids, in the order printed. */
function installTwo(): string[] {
  const install = cli("setup", "install", "--agent", "opencode,antigravity");
  expect(install.status).toBe(0);
  return [...install.stdout.matchAll(/backup (\S+) \(undo/g)].map((m) => m[1]!);
}

const ONE_ID = "setup restore takes one backup id; run it once per id.";

describe("factory setup restore with more than one id", () => {
  it("rejects two ids with a clear message and exit 1, writing nothing", async () => {
    const [a, b] = installTwo();
    expect(a && b && a !== b).toBeTruthy();
    const before = await snapshot();
    const run = cli("setup", "restore", a!, b!);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(ONE_ID);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("rejects the same id twice, writing nothing", async () => {
    const [a] = installTwo();
    const before = await snapshot();
    const run = cli("setup", "restore", a!, a!);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(ONE_ID);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("rejects an unknown extra id even after a valid one, writing nothing", async () => {
    const [a] = installTwo();
    const before = await snapshot();
    const run = cli("setup", "restore", a!, "no-such-id");
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).toBe(ONE_ID);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("restores exactly one id as before and lets a following option through unchanged", async () => {
    const [a] = installTwo();
    const withOption = cli("setup", "restore", a!, "--json");
    expect(withOption.status).toBe(0);
    expect(withOption.stderr).toBe("");
    expect(withOption.stdout).toMatch(/^restored /);
    // After the restore the same id has nothing left to undo the same way twice; run a plain one-id restore too.
    const plain = cli("setup", "restore", a!);
    expect(plain.status).toBe(0);
    expect(plain.stdout).toMatch(/^restored /);
  }, 60_000);

  it("keeps the previous messages for no id and for an unknown single id", async () => {
    const none = cli("setup", "restore");
    expect(none.status).toBe(1);
    expect(none.stderr.trim()).toBe("setup restore needs a backup id (printed by setup install).");
    expect(none.stdout).toBe("");
    const before = await snapshot();
    const unknown = cli("setup", "restore", "no-such-id");
    expect(unknown.status).not.toBe(0);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("documents the single id in the usage text", () => {
    const help = cli("--help");
    expect(help.stdout).toContain("factory setup restore <backup id>");
    expect(help.stdout).toContain("one id per run");
  }, 60_000);
});
