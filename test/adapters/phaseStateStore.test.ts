import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPhaseStateStore, readAppPlanId } from "../../src/adapters/phaseStateStore.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";

let repo: string;
beforeEach(async () => void (repo = await mkdtemp(join(tmpdir(), "factory-phases-"))));
afterEach(async () => rm(repo, { recursive: true, force: true }));

const state: PhaseRunState = {
  planId: "p-shop",
  planVersion: 2,
  phases: [{ id: "p1", title: "One", status: "waiting-human", prUrl: "https://github.com/acme/shop/pull/1", reason: "high risk", risk: "high", rounds: 2, costUsd: 3.5, updatedAt: "2030-01-01T00:00:00.000Z" }],
};

describe("JsonPhaseStateStore", () => {
  it("returns undefined when nothing was saved", async () => {
    expect(await new JsonPhaseStateStore().load(repo)).toBeUndefined();
  });

  it("saves to <repo>/.factory/phases.json and loads it back, leaving no temp file", async () => {
    const store = new JsonPhaseStateStore();
    await store.save(repo, state);
    expect(await store.load(repo)).toEqual(state);
    expect(JSON.parse(await readFile(join(repo, ".factory", "phases.json"), "utf8"))).toEqual(state);
    expect(await readdir(join(repo, ".factory"))).toEqual(["phases.json"]);
  });

  it("keeps a phase's separate causes and the owner's answer", async () => {
    const store = new JsonPhaseStateStore();
    const answered: PhaseRunState = {
      ...state,
      phases: [{ ...state.phases[0]!, reasons: ["high risk: touches auth"], answer: { text: "Use the official API.", reasons: ["high risk: touches auth"], at: "2030-01-02T00:00:00.000Z" } }],
    };
    await store.save(repo, answered);
    expect(await store.load(repo)).toEqual(answered);
  });

  it("keeps the pull request a retry replaced, and loads a file that has no such field", async () => {
    const store = new JsonPhaseStateStore();
    const retried: PhaseRunState = { ...state, phases: [{ ...state.phases[0]!, status: "pending", prUrl: undefined, supersededPrUrl: "https://github.com/acme/shop/pull/1" }] };
    await store.save(repo, retried);
    expect((await store.load(repo))!.phases[0]!.supersededPrUrl).toBe("https://github.com/acme/shop/pull/1");
    await store.save(repo, state);
    expect((await store.load(repo))!.phases[0]!.supersededPrUrl).toBeUndefined();
  });

  it("keeps a waiting phase's advice and an advice error, and still loads a file written before advice existed", async () => {
    const store = new JsonPhaseStateStore();
    const options = [
      { label: "Opus-MT", tradeoffs: "local", why: "offline" },
      { label: "Bergamot", tradeoffs: "stale", why: "abandoned" },
    ];
    const advised: PhaseRunState = {
      ...state,
      phases: [
        { ...state.phases[0]!, advice: { decisions: [{ question: "Which translator?", options, recommended: 0 }], costUsd: 0.12, model: "m", at: "2030-01-02T00:00:00.000Z" } },
        { ...state.phases[0]!, id: "p2", adviceError: "agent ended with error_max_budget_usd" },
      ],
    };
    await store.save(repo, advised);
    expect(await store.load(repo)).toEqual(advised);
    await writeFile(join(repo, ".factory", "phases.json"), JSON.stringify(state), "utf8");
    expect(await store.load(repo)).toEqual(state);
  });

  it("refuses stored advice with fewer than 2 options", async () => {
    await mkdir(join(repo, ".factory"));
    const bad = { ...state, phases: [{ ...state.phases[0]!, advice: { decisions: [{ question: "?", options: [{ label: "a", tradeoffs: "b", why: "c" }], recommended: 0 }], costUsd: 0, model: "m", at: "x" } }] };
    await writeFile(join(repo, ".factory", "phases.json"), JSON.stringify(bad), "utf8");
    await expect(new JsonPhaseStateStore().load(repo)).rejects.toThrow(/Malformed phases file/);
  });

  it("overwrites the previous state", async () => {
    const store = new JsonPhaseStateStore();
    await store.save(repo, state);
    await store.save(repo, { ...state, planVersion: 3 });
    expect((await store.load(repo))?.planVersion).toBe(3);
  });

  it("fails loudly on a malformed file instead of starting over", async () => {
    await mkdir(join(repo, ".factory"));
    await writeFile(join(repo, ".factory", "phases.json"), '{"planId": 1}', "utf8");
    await expect(new JsonPhaseStateStore().load(repo)).rejects.toThrow(/Malformed phases file/);
  });
});

describe("JsonPhaseStateStore.update", () => {
  const bump = (s: PhaseRunState | undefined) => ({ ...s!, planVersion: s!.planVersion + 1 });
  const pause = () => new Promise((r) => setTimeout(r, 20));

  it("runs read-modify-write updates one at a time, so concurrent updates all persist", async () => {
    const store = new JsonPhaseStateStore();
    await store.save(repo, state);
    await Promise.all(Array.from({ length: 5 }, () => store.update(repo, async (s) => { await pause(); return bump(s); })));
    expect((await store.load(repo))?.planVersion).toBe(state.planVersion + 5);
    expect(await readdir(join(repo, ".factory"))).toEqual(["phases.json"]);
  });

  it("saves nothing when the update returns undefined, and still releases the lock", async () => {
    const store = new JsonPhaseStateStore();
    await store.save(repo, state);
    expect(await store.update(repo, () => undefined)).toEqual(state);
    expect((await store.update(repo, bump))?.planVersion).toBe(state.planVersion + 1);
  });

  it("releases the lock when the update throws", async () => {
    const store = new JsonPhaseStateStore();
    await store.save(repo, state);
    await expect(store.update(repo, () => { throw new Error("refused"); })).rejects.toThrow("refused");
    expect((await store.update(repo, bump))?.planVersion).toBe(state.planVersion + 1);
  });

  it("takes over a stale lock and waits a bounded time for a held one", async () => {
    const store = new JsonPhaseStateStore({ lockWaitMs: 100, staleLockMs: 1000 });
    await store.save(repo, state);
    const lock = join(repo, ".factory", "phases.json.lock");
    await writeFile(lock, "12345", "utf8");
    await expect(store.update(repo, bump)).rejects.toThrow(/locked/);
    const old = new Date(Date.now() - 5000);
    await utimes(lock, old, old);
    expect((await store.update(repo, bump))?.planVersion).toBe(state.planVersion + 1);
  });

  it("tries to create the lock again after taking over a stale one even when the wait has already run out", async () => {
    const store = new JsonPhaseStateStore({ lockWaitMs: -1, staleLockMs: 1000 });
    await store.save(repo, state);
    const lock = join(repo, ".factory", "phases.json.lock");
    await writeFile(lock, "12345", "utf8");
    const old = new Date(Date.now() - 5000);
    await utimes(lock, old, old);
    expect((await store.update(repo, bump))?.planVersion).toBe(state.planVersion + 1);
  });

  it("still fails promptly on a fresh lock when the wait is already over", async () => {
    const store = new JsonPhaseStateStore({ lockWaitMs: -1, staleLockMs: 60_000 });
    await store.save(repo, state);
    const lock = join(repo, ".factory", "phases.json.lock");
    await writeFile(lock, "other", "utf8");
    await expect(store.update(repo, bump)).rejects.toMatchObject({ name: "LockTimeoutError" });
    expect(await readFile(lock, "utf8")).toBe("other");
  });

  it("lets many saves run at once in one process without their temp files colliding", async () => {
    const store = new JsonPhaseStateStore();
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.save(repo, { ...state, planVersion: i + 1 })));
    expect(await readdir(join(repo, ".factory"))).toEqual(["phases.json"]);
  });
});

describe("readAppPlanId", () => {
  it("reads planId from .factory/app.json, and is undefined when the file is missing or has none", async () => {
    expect(await readAppPlanId(repo)).toBeUndefined();
    await mkdir(join(repo, ".factory"));
    await writeFile(join(repo, ".factory", "app.json"), JSON.stringify({ planId: "p-shop", planVersion: 1, platform: "pc", stack: "node" }), "utf8");
    expect(await readAppPlanId(repo)).toBe("p-shop");
    await writeFile(join(repo, ".factory", "app.json"), "{}", "utf8");
    expect(await readAppPlanId(repo)).toBeUndefined();
  });
});
