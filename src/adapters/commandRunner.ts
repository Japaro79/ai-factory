import { execFile, spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { extname, join, posix, win32 } from "node:path";

/** Runs a program without a shell; rejects when it cannot start or exits non-zero. */
export type CommandRunner = (command: string, args: string[]) => Promise<void>;

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ProcessOptions {
  /** Written to the program's stdin, which is then closed. */
  input?: string;
  cwd?: string;
  timeoutMs: number;
}

/** Runs a program without a shell and returns its exit code and output; rejects only when it cannot start or times out. */
export type ProcessRunner = (command: string, args: string[], options: ProcessOptions) => Promise<ProcessResult>;

function execFileAsync(file: string, args: string[], windowsVerbatimArguments = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 60_000, windowsVerbatimArguments }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim() || error.message));
      else resolve(String(stdout));
    });
  });
}

/** One argument for a cmd.exe command line, inside double quotes. */
function cmdQuote(arg: string): string {
  // Inside double quotes cmd.exe takes & | < > ( ) ^ and spaces literally, but still expands %VAR% and ends the
  // quote at another ". Those cannot be escaped reliably for both cmd.exe and the batch file it starts, so refuse them.
  if (/["%\r\n]/.test(arg)) throw new Error(`cannot pass ${JSON.stringify(arg)} safely through cmd.exe; run the command by hand`);
  return `"${arg}"`;
}

const RUNNABLE_EXTENSIONS = [".exe", ".cmd", ".bat"];

/**
 * The file `command` names in the absolute PATH folders, or undefined when none has it. Unlike `where`, which looks in
 * the current folder first, it never reads the current folder: empty, `.` and other relative PATH entries are skipped,
 * so a `claude.cmd` planted in the working folder cannot run. On Windows each folder is tried, in PATH order, with the
 * PATHEXT extensions (default `.COM;.EXE;.BAT;.CMD`) the runner can start: .exe, .cmd and .bat.
 */
export async function resolveOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string | undefined> {
  const windows = platform === "win32";
  const pathApi = windows ? win32 : posix;
  const folders = ((windows ? (env.PATH ?? env.Path) : env.PATH) ?? "").split(pathApi.delimiter).filter((f) => f !== "" && pathApi.isAbsolute(f));
  const names = windows
    ? (env.PATHEXT ?? env.Pathext ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => RUNNABLE_EXTENSIONS.includes(ext))
        .map((ext) => command + ext)
    : [command];
  for (const folder of folders) {
    for (const name of names) {
      const file = join(folder, name);
      if (await stat(file).then((s) => s.isFile(), () => false)) return file;
    }
  }
  return undefined;
}

/**
 * How to start `command` without a shell. Elsewhere than Windows that is the command itself. On Windows `claude` or
 * `codex` is often an npm `.cmd` shim, which execFile cannot start without a shell (Node refuses since CVE-2024-27980).
 * So it resolves the real file with `resolveOnPath` (absolute PATH folders only, never the current folder) and starts
 * an `.exe` directly; for a `.cmd` or `.bat` it runs `cmd.exe /d /v:off /s /c "<quoted line>"` with verbatim arguments:
 * /d skips AutoRun scripts, /v:off stops delayed expansion of !VAR! even when the registry turns it on, /s keeps the
 * outer quotes predictable, and every part is double-quoted (spaces in paths are fine)
 * after refusing the characters that quoting cannot neutralize.
 */
async function startLine(command: string, args: string[]): Promise<{ file: string; args: string[]; verbatim: boolean }> {
  if (process.platform !== "win32") return { file: command, args, verbatim: false };
  const file = await resolveOnPath(command, process.env, process.platform);
  if (!file) throw new Error(`${command} not found as an .exe, .cmd or .bat on PATH`);
  if (extname(file).toLowerCase() === ".exe") return { file, args, verbatim: false };
  const line = [file, ...args].map(cmdQuote).join(" ");
  return { file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${line}"`], verbatim: true };
}

/** The default runner: execFile, never a shell string, started as `startLine` describes. */
export const runCommand: CommandRunner = async (command, args) => {
  const start = await startLine(command, args);
  await execFileAsync(start.file, start.args, start.verbatim);
};

/** How long a timed-out run waits for the kill to finish before it gives up and settles anyway. */
const KILL_GRACE_MS = 5_000;
/** Elsewhere than Windows: how long the direct child gets to leave after SIGTERM before it is sent SIGKILL. */
const TERM_GRACE_MS = 2_000;
/** On Windows: how long `taskkill` gets before the direct child is killed instead. */
const TASKKILL_TIMEOUT_MS = 3_000;

/**
 * An absolute path to `file` in the Windows System32 folder, never a bare name: Node resolves a bare program name by
 * looking in the current folder first, so a planted copy there could run. The Windows folder is `SystemRoot`, else
 * `windir`, taken only when absolute, else `C:\Windows`.
 */
export function windowsSystem32Path(file: string, env: NodeJS.ProcessEnv): string {
  const root = [env.SystemRoot, env.windir].find((value) => value !== undefined && win32.isAbsolute(value)) ?? "C:\\Windows";
  return win32.join(root, "System32", file);
}

/** The part of a child process the killer needs. */
export interface KillableChild {
  kill(signal?: NodeJS.Signals): boolean;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  once?(event: "exit", listener: () => void): unknown;
}

const hasExited = (child?: KillableChild) => child !== undefined && (child.exitCode != null || child.signalCode != null);

export interface KillDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnKiller?: typeof spawn;
  termGraceMs?: number;
  killerTimeoutMs?: number;
}

/**
 * Stops the process `pid` it spawned; it never rejects and never touches a process that already exited.
 * - Windows: `child.kill()` ends only the direct child, which for an npm shim is `cmd.exe`, so the real program keeps
 *   the pipes open. `taskkill /pid <pid> /T /F` ends that one pid and every process it started (never a kill by
 *   name). If taskkill is missing, throws, fails or hangs, the direct child is killed instead.
 * - Elsewhere: SIGTERM to the direct child only (npm's codex launcher forwards it to the native program), then SIGKILL
 *   if it is still alive after a short grace. Processes the child started and did not forward the signal to can
 *   outlive it; the run still settles.
 */
export async function killProcessTree(pid: number, child?: KillableChild, deps: KillDeps = {}): Promise<void> {
  if (hasExited(child)) return;
  const env = deps.env ?? process.env;
  if ((deps.platform ?? process.platform) !== "win32") {
    child?.kill("SIGTERM");
    if (!child?.once) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, deps.termGraceMs ?? TERM_GRACE_MS);
      timer.unref();
      child.once?.("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
    if (!hasExited(child)) child.kill("SIGKILL");
    return;
  }
  const taskkill = windowsSystem32Path("taskkill.exe", env);
  const root = win32.dirname(win32.dirname(taskkill));
  await new Promise<void>((done) => {
    try {
      const killer = (deps.spawnKiller ?? spawn)(taskkill, ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        env: { ...env, SystemRoot: root },
      });
      const timer = setTimeout(() => {
        killer.kill();
        done();
      }, deps.killerTimeoutMs ?? TASKKILL_TIMEOUT_MS);
      timer.unref();
      const finish = () => {
        clearTimeout(timer);
        done();
      };
      killer.on("error", finish);
      killer.on("close", finish);
    } catch {
      done();
    }
  });
  // Whatever taskkill did, a direct child still running is stopped.
  if (!hasExited(child)) child?.kill("SIGKILL");
}

export interface ProcessRunnerDeps {
  killTree?: (pid: number, child: ChildProcess) => Promise<void>;
  killGraceMs?: number;
}

/**
 * Builds a runner like `runCommand`, started the same way and never through a shell, but with stdin, a working folder
 * and a timeout, and it returns the exit code with both outputs instead of rejecting on a non-zero exit. On timeout it
 * stops the spawned process (its whole tree on Windows; see `killProcessTree`) and rejects without waiting for the pipes to
 * close, so a grandchild that outlives the kill cannot keep the caller waiting.
 */
export function createProcessRunner(deps: ProcessRunnerDeps = {}): ProcessRunner {
  const killTree = deps.killTree ?? killProcessTree;
  const grace = deps.killGraceMs ?? KILL_GRACE_MS;
  return async (command, args, options) => {
    const start = await startLine(command, args);
    return new Promise((resolve, reject) => {
      const child = spawn(start.file, start.args, {
        cwd: options.cwd,
        windowsVerbatimArguments: start.verbatim,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const settle = (done: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(() => {
        const timedOut = () => reject(new Error(`${command} was stopped after at most ${options.timeoutMs} ms`));
        if (settled) return;
        settled = true;
        const killed = child.pid === undefined ? Promise.resolve() : Promise.resolve().then(() => killTree(child.pid!, child)).catch(() => {});
        // Settle once the kill is done, or after the grace period when it hangs; never wait for `close`.
        const giveUp = new Promise<void>((r) => setTimeout(r, grace).unref());
        void Promise.race([killed, giveUp]).then(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          timedOut();
        });
      }, options.timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", (error) => settle(() => reject(error)));
      child.on("close", (code, signal) =>
        settle(() => {
          if (code === null) reject(new Error(`${command} was stopped (${signal ?? "unknown signal"}) after at most ${options.timeoutMs} ms`));
          else resolve({ code, stdout, stderr });
        }),
      );
      // A program that exits without reading its stdin closes the pipe; that is its answer, not an error of ours.
      child.stdin.on("error", () => {});
      child.stdin.end(options.input ?? "");
    });
  };
}

/** The default runner. */
export const runProcess: ProcessRunner = createProcessRunner();
