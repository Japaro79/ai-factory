import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPhaseStateStore } from "../../src/adapters/phaseStateStore.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const storeUrl = pathToFileURL(resolve(fileURLToPath(new URL("../../src/adapters/phaseStateStore.ts", import.meta.url)))).href;

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "factory-lock-"))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

const add = (id: string) => (s: PhaseRunState | undefined): PhaseRunState => ({
  ...(s ?? { planId: "p", planVersion: 1, phases: [] }),
  phases: [...(s?.phases ?? []), { id, title: "", status: "pending", updatedAt: "x" }],
});

/** Runs `node tsx worker` and resolves with its stdout. */
const run = (args: string[]) =>
  new Promise<string>((done, fail) => {
    const child = spawn(process.execPath, [tsx, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", fail);
    child.on("close", () => done(out));
  });

describe("phases.json lock across processes", () => {
  it("lets several processes update phases.json at once without losing or failing an update", async () => {
    const repo = join(dir, "repo");
    const worker = join(dir, "worker.mts");
    await writeFile(
      worker,
      [
        `import { JsonPhaseStateStore } from ${JSON.stringify(storeUrl)};`,
        "const [repo, who, n] = process.argv.slice(2);",
        "const store = new JsonPhaseStateStore({ lockWaitMs: 60_000 });",
        "let errors = 0;",
        "for (let i = 0; i < Number(n); i++) {",
        "  try {",
        "    await store.update(repo, (s) => ({ ...(s ?? { planId: 'p', planVersion: 1, phases: [] }), phases: [...(s?.phases ?? []), { id: `${who}-${i}`, title: '', status: 'pending', updatedAt: 'x' }] }));",
        "  } catch (e) { errors++; console.error(String(e)); }",
        "}",
        "console.log(errors);",
      ].join("\n"),
      "utf8",
    );
    const outs = await Promise.all(Array.from({ length: 6 }, (_, w) => run([worker, repo, `w${w}`, "150"])));
    expect(outs.map((o) => o.trim())).toEqual(Array(6).fill("0"));
    expect((await new JsonPhaseStateStore().load(repo))?.phases).toHaveLength(900);
  }, 120_000);

  it("lets only one waiter take over a stale lock, so updates never run together", async () => {
    let running = 0;
    let most = 0;
    for (let trial = 0; trial < 30; trial++) {
      const repo = join(dir, `r${trial}`);
      await mkdir(join(repo, ".factory"), { recursive: true });
      const lock = join(repo, ".factory", "phases.json.lock");
      await writeFile(lock, "dead-holder", "utf8");
      const old = new Date(Date.now() - 3_600_000);
      await utimes(lock, old, old);
      const results = await Promise.allSettled(
        ["a", "b", "c"].map((id) =>
          new JsonPhaseStateStore({ lockWaitMs: 5_000 }).update(repo, async (s) => {
            most = Math.max(most, ++running);
            await new Promise((r) => setTimeout(r, 30));
            running--;
            return add(id)(s);
          }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      expect((await new JsonPhaseStateStore().load(repo))?.phases.map((p) => p.id).sort()).toEqual(["a", "b", "c"]);
    }
    expect(most).toBe(1);
  }, 60_000);

  it("never removes a lock it no longer owns when releasing", async () => {
    const repo = join(dir, "repo");
    const store = new JsonPhaseStateStore({ staleLockMs: 1 });
    const lock = join(repo, ".factory", "phases.json.lock");
    await store.update(repo, async (s) => {
      // Another process took the lock over meanwhile (it looked stale to it).
      await writeFile(lock, "someone-else", "utf8");
      return add("a")(s);
    });
    await expect(import("node:fs/promises").then((fs) => fs.readFile(lock, "utf8"))).resolves.toBe("someone-else");
  });
});
