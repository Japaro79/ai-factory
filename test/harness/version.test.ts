import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFactoryVersion, runDoctor, type DoctorRun } from "../../src/harness/doctor.ts";

const repo = resolve(__dirname, "..", "..");
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

let root: string;
let home: string;
let factoryHome: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-version-"));
  home = join(root, "home");
  factoryHome = join(root, "factory");
  await mkdir(join(factoryHome, "node_modules", "tsx", "dist"), { recursive: true });
  await writeFile(join(factoryHome, "node_modules", "tsx", "dist", "cli.mjs"), "");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const cli = (...args: string[]) => {
  expect(resolve(home)).not.toBe(resolve(homedir()));
  return spawnSync(process.execPath, [TSX_CLI, join(repo, "src", "cli.ts"), ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim() },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
};

async function doctor(json: boolean, over: Partial<DoctorRun> = {}) {
  const out: string[] = [];
  const code = await runDoctor({
    home,
    factoryHome,
    notesFile: join(home, "notes.db"),
    nodeVersion: "v22.13.0",
    agentList: "claude-code",
    hasCommand: async () => true,
    json,
    out: (l) => out.push(l),
    err: () => {},
    ...over,
  });
  return { code, out };
}

describe("factory --version", () => {
  it.each([["--version"], ["-v"]])("%s prints the package.json version alone and exits 0", async (flag) => {
    const expected = (JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { version: string }).version;
    const result = cli(flag);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${expected}\n`);
    expect(result.stderr).toBe("");
  }, 60_000);

  it.each([["projects", "-v"], ["-v", "projects"], ["setup", "doctor", "--version"]])("%s after or before a command is refused, running nothing", (...args) => {
    const result = cli(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("--version and -v must be the only argument; nothing was run.\n");
  }, 60_000);

  it("lists the flag in the usage and leaves the usage of no command exit code alone", () => {
    const none = cli();
    expect(none.status).toBe(1);
    expect(none.stdout).toContain("factory --version | -v");
  }, 60_000);
});

describe("readFactoryVersion", () => {
  it("reads the version, and is undefined for a missing, broken or version-less package.json", async () => {
    expect(await readFactoryVersion(factoryHome)).toBeUndefined();
    await writeFile(join(factoryHome, "package.json"), "{ not json");
    expect(await readFactoryVersion(factoryHome)).toBeUndefined();
    await writeFile(join(factoryHome, "package.json"), JSON.stringify({ name: "x" }));
    expect(await readFactoryVersion(factoryHome)).toBeUndefined();
    await writeFile(join(factoryHome, "package.json"), JSON.stringify({ version: "1.2.3" }));
    expect(await readFactoryVersion(factoryHome)).toBe("1.2.3");
  });
});

describe("setup doctor shows the version", () => {
  it("prints a version line first, and the rest of the output is what it was without it", async () => {
    const before = await doctor(false);
    await writeFile(join(factoryHome, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const after = await doctor(false);
    expect(after.out[0]).toBe("version 1.2.3");
    expect(after.out.slice(1)).toEqual(before.out);
    expect(after.code).toBe(before.code);
  });

  it("adds a top-level version field to --json and keeps the rest", async () => {
    const before = JSON.parse((await doctor(true)).out.join("\n"));
    expect(before).not.toHaveProperty("version");
    await writeFile(join(factoryHome, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const after = JSON.parse((await doctor(true)).out.join("\n"));
    expect(after.version).toBe("1.2.3");
    const { version: _version, ...rest } = after;
    expect(rest).toEqual(before);
  });
});
