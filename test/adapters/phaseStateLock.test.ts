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

  it("never takes over a live holder that runs longer than the stale time", async () => {
    const repo = join(dir, "repo");
    let running = 0;
    let most = 0;
    const hold = (id: string, ms: number) =>
      new JsonPhaseStateStore({ lockWaitMs: 10_000, staleLockMs: 100 }).update(repo, async (s) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, ms));
        running--;
        return add(id)(s);
      });
    const results = await Promise.allSettled([hold("slow", 700), hold("b", 20), hold("c", 20)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(most).toBe(1);
    expect((await new JsonPhaseStateStore().load(repo))?.phases.map((p) => p.id).sort()).toEqual(["b", "c", "slow"]);
  }, 30_000);

  it("keeps every update and one holder at a time while short stale times force takeovers of crashed holders", async () => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".factory"), { recursive: true });
    const lock = join(repo, ".factory", "phases.json.lock");
    await writeFile(lock, "dead-holder", "utf8");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(lock, old, old);
    let running = 0;
    let most = 0;
    const worker = async (who: string) => {
      const store = new JsonPhaseStateStore({ lockWaitMs: 20_000, staleLockMs: 60 });
      for (let i = 0; i < 6; i++) {
        await store.update(repo, async (s) => {
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 40));
          running--;
          return add(`${who}${i}`)(s);
        });
      }
    };
    await Promise.all(["a", "b", "c", "d"].map(worker));
    expect(most).toBe(1);
    expect((await new JsonPhaseStateStore().load(repo))?.phases).toHaveLength(24);
  }, 60_000);

  it("restores a lock that is not its own when releasing, leaving its content and age", async () => {
    const repo = join(dir, "repo");
    const store = new JsonPhaseStateStore({ staleLockMs: 60_000 });
    const lock = join(repo, ".factory", "phases.json.lock");
    await store.update(repo, async (s) => {
      await writeFile(lock, "someone-else", "utf8");
      return add("a")(s);
    });
    const { readFile, readdir } = await import("node:fs/promises");
    expect(await readFile(lock, "utf8")).toBe("someone-else");
    expect((await readdir(join(repo, ".factory"))).sort()).toEqual(["phases.json", "phases.json.lock"]);
  });

  it("waits for the takeover guard before releasing, so a lock replaced meanwhile is never removed", async () => {
    const repo = join(dir, "repo");
    const lock = join(repo, ".factory", "phases.json.lock");
    const guard = `${lock}.takeover`;
    const { readFile } = await import("node:fs/promises");
    let freedAt = 0;
    await new JsonPhaseStateStore({ staleLockMs: 60_000 }).update(repo, async (s) => {
      // A takeover is in progress while this holder releases; it replaces the lock and then frees the guard.
      await writeFile(guard, "takeover", "utf8");
      setTimeout(() => void writeFile(lock, "someone-else", "utf8").then(() => rm(guard)).then(() => (freedAt = Date.now())), 150);
      return add("a")(s);
    });
    expect(freedAt).toBeGreaterThan(0);
    expect(await readFile(lock, "utf8")).toBe("someone-else");
  });

  it("leaves its lock in place when the guard stays busy, and a later update takes it over once it is stale", async () => {
    const repo = join(dir, "repo");
    const lock = join(repo, ".factory", "phases.json.lock");
    const guard = `${lock}.takeover`;
    await new JsonPhaseStateStore({ staleLockMs: 60_000 }).update(repo, async (s) => {
      await writeFile(guard, "takeover", "utf8");
      return add("a")(s);
    });
    const { stat } = await import("node:fs/promises");
    expect((await stat(lock)).isFile()).toBe(true);
    const old = new Date(Date.now() - 3_600_000);
    await utimes(lock, old, old);
    await utimes(guard, old, old);
    await new JsonPhaseStateStore({ staleLockMs: 50, lockWaitMs: 5_000 }).update(repo, add("b"));
    expect((await new JsonPhaseStateStore().load(repo))?.phases.map((p) => p.id)).toEqual(["a", "b"]);
  }, 15_000);

  it("leaves neither the lock nor the guard behind after an update", async () => {
    const repo = join(dir, "repo");
    await new JsonPhaseStateStore().update(repo, add("a"));
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(join(repo, ".factory"))).toEqual(["phases.json"]);
  });

  it("fails with a lock timeout error when the lock stays held", async () => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".factory"), { recursive: true });
    await writeFile(join(repo, ".factory", "phases.json.lock"), "live-holder", "utf8");
    await expect(new JsonPhaseStateStore({ lockWaitMs: 100, staleLockMs: 60_000 }).update(repo, add("a"))).rejects.toMatchObject({ name: "LockTimeoutError", message: expect.stringMatching(/locked by another process/) });
  });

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
