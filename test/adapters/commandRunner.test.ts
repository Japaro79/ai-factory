import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { createProcessRunner, killProcessTree, runProcess, windowsSystem32Path, type KillableChild } from "../../src/adapters/commandRunner.ts";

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
async function hangingTree(forwardSigterm = false): Promise<{ script: string; pidFile: string }> {
  const pidFile = join(dir, "grandchild.pid");
  const script = join(dir, "tree.cjs");
  await writeFile(
    script,
    `const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
${forwardSigterm ? 'process.on("SIGTERM", () => { try { process.kill(g.pid, "SIGTERM"); } catch {} process.exit(0); });' : ""}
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

  it("settles on timeout even when a grandchild keeps the pipes open, and the tree ends where the wrapper forwards the stop", async () => {
    // The wrapper forwards SIGTERM to its child on POSIX like npm's codex launcher; on Windows the tree kill ends both.
    const { script, pidFile } = await hangingTree(true);
    const started = Date.now();
    await expect(runProcess("node", [script], { timeoutMs: 1_500 })).rejects.toThrow(/was stopped after at most 1500 ms/);
    expect(Date.now() - started).toBeLessThan(15_000);
    const pid = await readPid(pidFile);
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    const stillAlive = alive(pid);
    reap(pid);
    expect(stillAlive).toBe(false);
  }, 30_000);

  it("leaves no timer behind when the program finishes before the timeout", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const before = timers();
    await runProcess("node", ["-e", "0"], { timeoutMs: 600_000 });
    expect(timers()).toBeLessThanOrEqual(before);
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

/** A stand-in child: records the signals sent to it and can exit on a given one. */
function fakeChild(exitOn?: NodeJS.Signals) {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    signals: [] as string[],
    kill(signal: NodeJS.Signals = "SIGTERM") {
      child.signals.push(signal);
      if (signal === exitOn) {
        child.signalCode = signal;
        setImmediate(() => emitter.emit("exit"));
      }
      return true;
    },
  });
  return child satisfies KillableChild;
}

/** A stand-in taskkill: records how it was started and then errors, closes or hangs. */
function fakeSpawn(behavior: "close" | "error" | "throw" | "hang") {
  const calls: { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
  let killed = false;
  const spawnKiller = ((file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ file, args, env: options.env });
    if (behavior === "throw") throw new Error("spawn EPERM");
    const killer = Object.assign(new EventEmitter(), {
      kill: () => {
        killed = true;
        return true;
      },
    });
    if (behavior === "close") setImmediate(() => killer.emit("close", 0));
    if (behavior === "error") setImmediate(() => killer.emit("error", new Error("spawn ENOENT")));
    return killer;
  }) as never;
  return { spawnKiller, calls, wasKilled: () => killed };
}

describe("windowsSystem32Path", () => {
  it("uses an absolute SystemRoot, else windir, else C:\\Windows, never a relative folder", () => {
    expect(windowsSystem32Path("taskkill.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\taskkill.exe");
    expect(windowsSystem32Path("taskkill.exe", { SystemRoot: "", windir: "E:\\W" })).toBe("E:\\W\\System32\\taskkill.exe");
    expect(windowsSystem32Path("taskkill.exe", { SystemRoot: "Windows", windir: "." })).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(windowsSystem32Path("taskkill.exe", {})).toBe("C:\\Windows\\System32\\taskkill.exe");
  });
});

describe("killProcessTree on Windows", () => {
  const deps = (spawnKiller: never, extra = {}) => ({ platform: "win32" as const, env: { SystemRoot: "Windows" }, spawnKiller, killerTimeoutMs: 100, ...extra });

  it("runs the absolute taskkill on that one pid with SystemRoot in its environment, and does not kill the child itself", async () => {
    const child = fakeChild();
    const k = fakeSpawn("close");
    await killProcessTree(4321, child, deps(k.spawnKiller));
    expect(k.calls).toEqual([{ file: "C:\\Windows\\System32\\taskkill.exe", args: ["/pid", "4321", "/T", "/F"], env: expect.objectContaining({ SystemRoot: "C:\\Windows" }) }]);
    expect(child.signals).toEqual(["SIGKILL"]);
  });

  for (const behavior of ["error", "throw", "hang"] as const) {
    it(`still kills the direct child when taskkill ${behavior === "throw" ? "throws synchronously" : behavior === "error" ? "cannot start" : "hangs"}`, async () => {
      const child = fakeChild();
      const k = fakeSpawn(behavior);
      await killProcessTree(1, child, deps(k.spawnKiller));
      expect(child.signals).toEqual(["SIGKILL"]);
      if (behavior === "hang") expect(k.wasKilled()).toBe(true);
    });
  }

  it("touches nothing when the child already exited", async () => {
    const child = fakeChild();
    child.exitCode = 0;
    const k = fakeSpawn("close");
    await killProcessTree(1, child, deps(k.spawnKiller));
    expect(k.calls).toEqual([]);
    expect(child.signals).toEqual([]);
  });
});

describe("killProcessTree elsewhere", () => {
  it("sends SIGTERM and no SIGKILL when the child leaves", async () => {
    const child = fakeChild("SIGTERM");
    await killProcessTree(1, child, { platform: "linux", termGraceMs: 2_000 });
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("sends SIGKILL after the grace when the child ignores SIGTERM", async () => {
    const child = fakeChild("SIGKILL");
    await killProcessTree(1, child, { platform: "linux", termGraceMs: 50 });
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("touches nothing when the child already exited", async () => {
    const child = fakeChild();
    child.signalCode = "SIGTERM";
    await killProcessTree(1, child, { platform: "linux" });
    expect(child.signals).toEqual([]);
  });
});

describe("createProcessRunner kill failures", () => {
  it("settles when the killer throws synchronously", async () => {
    const { script, pidFile } = await hangingTree();
    const run = createProcessRunner({
      killTree: () => {
        throw new Error("boom");
      },
    });
    await expect(run("node", [script], { timeoutMs: 1_000 })).rejects.toThrow(/was stopped/);
    reap(await readPid(pidFile));
  }, 30_000);
});
