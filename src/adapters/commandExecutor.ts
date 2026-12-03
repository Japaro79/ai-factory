import { spawn } from "node:child_process";
import type { CommandExecution, CommandExecutor } from "../application/ports.ts";
import { killProcessTree } from "./commandRunner.ts";

/** How much output is kept (the end of it) so a chatty build cannot fill memory. */
const MAX_OUTPUT = 100_000;
/** How long to wait for the pipes to close after the kill before settling anyway. */
const SETTLE_GRACE_MS = 3_000;

/** Runs a command through the platform shell; on timeout, or once `expectOutput` matches, the process tree is stopped. */
export class ShellCommandExecutor implements CommandExecutor {
  run(command: string, cwd: string, opts: { timeoutMs: number; expectOutput?: RegExp }): Promise<CommandExecution> {
    return new Promise((resolve) => {
      const posix = process.platform !== "win32";
      const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: posix, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let done = false;
      let matched: boolean | undefined = opts.expectOutput ? false : undefined;
      const finish = (result: Omit<CommandExecution, "output" | "matched">) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ...result, output, ...(matched === undefined ? {} : { matched }) });
      };
      const stop = async () => {
        if (child.pid === undefined) return;
        if (posix) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        } else await killProcessTree(child.pid, child);
      };
      let stopping: Omit<CommandExecution, "output" | "matched"> | undefined;
      const stopThenFinish = (result: Omit<CommandExecution, "output" | "matched">) => {
        if (stopping) return;
        stopping = result;
        void Promise.race([stop(), new Promise<void>((r) => setTimeout(r, SETTLE_GRACE_MS).unref())]).then(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(result);
        });
      };
      const onData = (chunk: string) => {
        output = (output + chunk).slice(-MAX_OUTPUT);
        if (opts.expectOutput && !matched && !done && !stopping && opts.expectOutput.test(output)) {
          matched = true;
          stopThenFinish({ code: null, timedOut: false });
        }
      };
      child.stdout.setEncoding("utf8").on("data", onData);
      child.stderr.setEncoding("utf8").on("data", onData);
      const timer = setTimeout(() => {
        if (!done) stopThenFinish({ code: null, timedOut: true });
      }, opts.timeoutMs);
      child.on("error", (error) => {
        output += String(error.message);
        finish({ code: null, timedOut: false });
      });
      child.on("close", (code) => finish(stopping ?? { code, timedOut: false }));
    });
  }
}
