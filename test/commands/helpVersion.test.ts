import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(__dirname, "..", "..");
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-help-version-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const cli = (...args: string[]) => {
  expect(resolve(root)).not.toBe(resolve(homedir()));
  return spawnSync(process.execPath, [TSX_CLI, join(repo, "src", "cli.ts"), ...args], {
    env: { ...process.env, HOME: root, USERPROFILE: root, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --disable-warning=ExperimentalWarning`.trim() },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
};

const packageVersion = async () => (JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { version: string }).version;

describe("the usage header", () => {
  it("--help starts with the package.json version, not a fixed number", async () => {
    const version = await packageVersion();
    const result = cli("--help");
    expect(result.status).toBe(1); // existing behavior: --help without a command exits 1
    expect(result.stdout.split(/\r?\n/)[0]).toBe(`AI Factory v${version}`);
    expect(result.stdout).not.toContain("AI Factory v0\n");
    expect(result.stderr).toBe("");
  }, 60_000);

  it("shows the same header with no arguments, keeping the exit code", async () => {
    const none = cli();
    expect(none.status).toBe(1);
    expect(none.stdout.split(/\r?\n/)[0]).toBe(`AI Factory v${await packageVersion()}`);
  }, 60_000);

  it("leaves the rest of the usage and --version as they were", async () => {
    const help = cli("--help").stdout;
    expect(help).toContain("Usage:\n  factory --version | -v                      Print the installed factory version.");
    const version = cli("--version");
    expect(version.status).toBe(0);
    expect(version.stdout).toBe(`${await packageVersion()}\n`);
    expect(version.stderr).toBe("");
  }, 60_000);
});
