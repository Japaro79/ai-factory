import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonBuildStatusStore } from "../../src/adapters/buildStatusStore.ts";

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "factory-build-"))));
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("JsonBuildStatusStore", () => {
  it("writes <root>/<id>/build.json atomically and loads it back", async () => {
    const store = new JsonBuildStatusStore(dir);
    expect(await store.load("p1")).toBeUndefined();
    const status = { status: "creating" as const, project: "shop", startedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:01.000Z" };
    await store.save("p1", status);
    expect(await store.load("p1")).toEqual(status);
    expect(JSON.parse(await readFile(join(dir, "p1", "build.json"), "utf8"))).toEqual(status);
    expect(await readdir(join(dir, "p1"))).toEqual(["build.json"]);
  });

  it("refuses an id that leaves the plans folder and a malformed file", async () => {
    const store = new JsonBuildStatusStore(dir);
    await expect(store.load("../x")).rejects.toThrow(/Invalid plan id/);
    await expect(store.save("a/b", { status: "done", startedAt: "x", updatedAt: "y" })).rejects.toThrow(/Invalid plan id/);
    await mkdir(join(dir, "bad"));
    await writeFile(join(dir, "bad", "build.json"), '{"status":"nope"}');
    await expect(store.load("bad")).rejects.toThrow(/Malformed build file/);
  });
});
