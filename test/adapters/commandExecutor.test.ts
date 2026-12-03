import { describe, expect, it } from "vitest";
import { ShellCommandExecutor } from "../../src/adapters/commandExecutor.ts";

const node = (code: string) => `node -e "${code}"`;
const exec = new ShellCommandExecutor();

describe("ShellCommandExecutor", () => {
  it("returns the exit code and output of a finished command", async () => {
    const r = await exec.run(node("console.log('hi');process.exit(3)"), process.cwd(), { timeoutMs: 20_000 });
    expect(r).toMatchObject({ code: 3, timedOut: false });
    expect(r.output).toContain("hi");
    expect(r.matched).toBeUndefined();
  });

  it("stops a command that outlives its timeout", async () => {
    const started = Date.now();
    const r = await exec.run(node("setInterval(()=>{},1000)"), process.cwd(), { timeoutMs: 1500 });
    expect(r).toMatchObject({ code: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("succeeds as soon as the output matches, and stops the still-running process", async () => {
    const r = await exec.run(node("console.log('listening on 3000');setInterval(()=>{},1000)"), process.cwd(), {
      timeoutMs: 20_000,
      expectOutput: /listening on \d+/,
    });
    expect(r).toMatchObject({ matched: true, timedOut: false });
  });

  it("reports matched=false when the command ends without matching", async () => {
    const r = await exec.run(node("console.log('nope')"), process.cwd(), { timeoutMs: 20_000, expectOutput: /ready/ });
    expect(r).toMatchObject({ code: 0, matched: false });
  });
});
