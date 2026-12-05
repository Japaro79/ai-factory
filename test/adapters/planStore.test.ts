import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPlanStore } from "../../src/adapters/planStore.ts";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { addVersion, validatePlan, type PlanRecord } from "../../src/domain/plan.ts";
import { plan } from "../domain/planFixture.ts";

let root: string;
beforeEach(async () => void (root = await mkdtemp(join(tmpdir(), "factory-plans-"))));
afterEach(async () => rm(root, { recursive: true, force: true }));

const at = new Date("2026-12-02T10:00:00Z");
const record = (): PlanRecord => addVersion({ id: "p-1", idea: "shop", platform: "pc", status: "draft", versions: [] }, plan(), "shop", at);

describe("JsonPlanStore", () => {
  it("writes plan.json and one v<N>.md per version, and reads the record back", async () => {
    const store = new JsonPlanStore(root);
    const v1 = record();
    await store.save(v1);
    const v2 = addVersion(v1, plan({ summary: "second" }), "more", at);
    await store.save(v2);
    expect((await readdir(join(root, "p-1"))).sort()).toEqual(["plan.json", "v1.md", "v2.md"]);
    expect(await store.load("p-1")).toEqual(v2);
    expect(await readFile(join(root, "p-1", "v2.md"), "utf8")).toContain("second");
  });

  it("never overwrites an existing version file", async () => {
    const store = new JsonPlanStore(root);
    await store.save(record());
    await writeFile(join(root, "p-1", "v1.md"), "hand edited", "utf8");
    await store.save(addVersion(record(), plan(), "more", at));
    expect(await readFile(join(root, "p-1", "v1.md"), "utf8")).toBe("hand edited");
  });

  it("returns undefined for an unknown id, lists plans in id order and refuses ids that escape the folder", async () => {
    const store = new JsonPlanStore(root);
    expect(await store.load("nope")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await store.save({ ...record(), id: "b" });
    await store.save({ ...record(), id: "a" });
    expect((await store.list()).map((r) => r.id)).toEqual(["a", "b"]);
    await expect(store.load("../x")).rejects.toThrow('Invalid plan id "../x"');
    await expect(store.save({ ...record(), id: "a/b" })).rejects.toThrow("Invalid plan id");
  });

  it("keeps the delivery proposal of a version through save and load, and still loads a plan stored without one", async () => {
    const store = new JsonPlanStore(root);
    const delivery = {
      platforms: ["windows" as const],
      smoke: { command: "npm start", timeoutSeconds: 20, expectOutput: "ready" },
      readme: { path: "README.md" },
      builds: { windows: { command: "npm run dist", artifacts: ["dist/app.exe"] } },
    };
    const withDelivery = addVersion({ id: "d-1", idea: "shop", platform: "pc", status: "draft", versions: [] }, plan({ delivery }), "shop", at);
    await store.save(withDelivery);
    expect(await store.load("d-1")).toEqual(withDelivery);
    expect(await readFile(join(root, "d-1", "v1.md"), "utf8")).toContain("`npm run dist`");

    await store.save(record());
    const loaded = await store.load("p-1");
    expect(loaded).toEqual(record());
    expect("delivery" in loaded!.versions[0]!.plan).toBe(false);
  });

  it("gives a clear error for a malformed plan.json", async () => {
    const store = new JsonPlanStore(root);
    await store.save(record());
    await writeFile(join(root, "p-1", "plan.json"), JSON.stringify({ id: "p-1", versions: [] }), "utf8");
    await expect(store.load("p-1")).rejects.toThrow(/Malformed plan file .*plan\.json/);
    await writeFile(join(root, "p-1", "plan.json"), "{not json", "utf8");
    await expect(store.load("p-1")).rejects.toThrow("Malformed plan file");
  });
});

describe("OfflinePlanner", () => {
  it("proposes the same valid plan for the same input, per platform, at no cost", async () => {
    const planner = new OfflinePlanner();
    const a = await planner.propose({ idea: "a todo list", platform: "pc" });
    expect(await planner.propose({ idea: "a todo list", platform: "pc" })).toEqual(a);
    expect([a.costUsd, a.model, a.output.platform]).toEqual([0, "offline", "pc"]);
    expect(a.output.stack.name).toBe("TypeScript + Electron");
    expect((await planner.propose({ idea: "x", platform: "mobile" })).output.stack.name).toBe("TypeScript + Expo (React Native)");
    expect((await planner.propose({ idea: "x", platform: "both" })).output.stack.name).toBe("TypeScript + Expo with web/desktop target");
  });

  it("proposes no delivery for its templates: none has a smoke command it can honestly back", async () => {
    const planner = new OfflinePlanner();
    for (const platform of ["pc", "mobile", "both"] as const) {
      const proposed = (await planner.propose({ idea: "x", platform })).output;
      expect("delivery" in proposed, platform).toBe(false);
      expect(() => validatePlan(proposed, platform)).not.toThrow();
    }
  });

  it("revises by appending the feedback as a task of the last phase, without touching the input", async () => {
    const planner = new OfflinePlanner();
    const current = plan();
    const r = await planner.revise({ current, feedback: "add  login" });
    expect(r.output.phases[0]!.tasks).toEqual(["scaffold", "Feedback: add login"]);
    expect(current.phases[0]!.tasks).toEqual(["scaffold"]);
    expect([r.costUsd, r.model]).toEqual([0, "offline"]);
  });

  it("keeps the delivery of the plan it revises", async () => {
    const delivery = {
      platforms: ["windows" as const],
      smoke: { command: "npm start", timeoutSeconds: 30, expectOutput: "ready" },
      readme: { path: "docs/RUN.md" },
      builds: { windows: { command: "npm run dist", artifacts: ["dist/app.exe"] } },
    };
    const current = plan({ delivery });
    const r = await new OfflinePlanner().revise({ current, feedback: "add login" });
    expect(r.output.delivery).toEqual(delivery);
    expect(r.output.phases[0]!.tasks).toEqual(["scaffold", "Feedback: add login"]);
  });
});
