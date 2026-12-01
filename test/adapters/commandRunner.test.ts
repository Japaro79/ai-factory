import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProcessRunner, runProcess } from "../../src/adapters/commandRunner.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-runner-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Best effort: ends a leftover test process. */
const reap = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
};

/** A parent that starts a grandchild sharing its pipes, records the grandchild's pid, then hangs like a stuck codex. */
async function hangingTree(): Promise<{ script: string; pidFile: string }> {
  const pidFile = join(dir, "grandchild.pid");
  const script = join(dir, "tree.cjs");
  await writeFile(
    script,
    `const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);`,
  );
  return { script, pidFile };
}

const readPid = async (file: string) => {
  for (let i = 0; i < 100; i++) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text) return Number(text);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the grandchild never started");
};

describe("runProcess", () => {
  it("returns the exit code and both outputs, and feeds stdin, without rejecting on a non-zero exit", async () => {
    const script = join(dir, "echo.cjs");
    await writeFile(script, `let d=""; process.stdin.on("data", c => d += c).on("end", () => { console.log("in:" + d); console.error("err"); process.exit(3); });`);
    const r = await runProcess("node", [script], { input: "hello", timeoutMs: 20_000 });
    expect(r).toEqual({ code: 3, stdout: "in:hello\n", stderr: "err\n" });
  });

  it("rejects when the program cannot start", async () => {
    await expect(runProcess("factory-no-such-program-xyz", [], { timeoutMs: 5_000 })).rejects.toThrow();
  });

  it("settles on timeout even when a grandchild keeps the pipes open", async () => {
    const { script, pidFile } = await hangingTree();
    const started = Date.now();
    await expect(runProcess("node", [script], { timeoutMs: 1_500 })).rejects.toThrow(/was stopped after at most 1500 ms/);
    expect(Date.now() - started).toBeLessThan(15_000);
    // Clean up what a POSIX direct kill leaves behind; on Windows the tree kill already ended it.
    const pid = await readPid(pidFile);
    reap(pid);
  }, 30_000);

  it.skipIf(process.platform !== "win32")("ends the program behind a .cmd shim on Windows, not only cmd.exe", async () => {
    // The shape of an npm shim: runProcess starts cmd.exe, which starts the real program.
    const pidFile = join(dir, "real.pid");
    await writeFile(join(dir, "hang.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    await writeFile(join(dir, "fakecodex.cmd"), `@echo off

node "${join(dir, "hang.cjs")}"

`);
    const before = process.env.PATH;
    process.env.PATH = `${dir};${before ?? ""}`;
    try {
      await expect(runProcess("fakecodex", [], { timeoutMs: 2_000 })).rejects.toThrow(/was stopped/);
    } finally {
      process.env.PATH = before;
    }
    const pid = await readPid(pidFile);
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    const stillAlive = alive(pid);
    reap(pid);
    expect(stillAlive).toBe(false);
  }, 30_000);
});

describe("createProcessRunner", () => {
  it("kills only the spawned pid's tree through the killer it is given", async () => {
    const { script, pidFile } = await hangingTree();
    const killed: number[] = [];
    const run = createProcessRunner({
      killTree: async (pid, child) => {
        killed.push(pid);
        child.kill("SIGKILL");
      },
    });
    await expect(run("node", [script], { timeoutMs: 1_000 })).rejects.toThrow(/was stopped/);
    expect(killed).toHaveLength(1);
    const pid = await readPid(pidFile);
    reap(pid);
  }, 30_000);

  it("still settles when the kill fails", async () => {
    const { script, pidFile } = await hangingTree();
    const run = createProcessRunner({ killTree: () => Promise.reject(new Error("taskkill failed")), killGraceMs: 200 });
    await expect(run("node", [script], { timeoutMs: 1_000 })).rejects.toThrow(/was stopped/);
    const pid = await readPid(pidFile);
    reap(pid);
  }, 30_000);

  it("still settles when the kill hangs, after the grace period", async () => {
    const { script, pidFile } = await hangingTree();
    const run = createProcessRunner({ killTree: () => new Promise<void>(() => {}), killGraceMs: 300 });
    const started = Date.now();
    await expect(run("node", [script], { timeoutMs: 1_000 })).rejects.toThrow(/was stopped/);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pid = await readPid(pidFile);
    reap(pid);
  }, 30_000);
});
