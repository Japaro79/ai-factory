import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { factoryCommand } from "../../src/harness/install.ts";

const home = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
let elsewhere: string;
beforeEach(async () => {
  elsewhere = await mkdtemp(join(tmpdir(), "factory-elsewhere-"));
});
afterEach(async () => {
  await rm(elsewhere, { recursive: true, force: true });
});

describe("the factory command run from a folder outside the checkout", () => {
  it("compiles the terminal UI with the checkout's JSX settings, so React is never needed in scope", async () => {
    // The probe stands in for src/cli.ts: same program, same flags, started from another folder.
    const probe = join(elsewhere, "probe.mjs");
    const ui = pathToFileURL(join(home, "src", "tui", "ConfigApp.tsx")).href;
    await writeFile(
      probe,
      `const m = await import(${JSON.stringify(ui)});\n` +
        "const s = Object.values(m).filter((v) => typeof v === 'function').map(String).join('');\n" +
        "console.log(/React\.createElement/.test(s) ? 'classic' : 'automatic');\n",
    );
    const [, ...args] = factoryCommand(home);
    const run = spawnSync(process.execPath, [...args.slice(0, -1), probe], { cwd: elsewhere, encoding: "utf8" });
    // Node may print its own warnings here (22 warns that SQLite is experimental); only the JSX failure matters.
    expect(run.stderr).not.toContain("React is not defined");
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe("automatic");
  });
});
