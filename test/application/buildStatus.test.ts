import { describe, expect, it } from "vitest";
import { isBuildActive, recordBuild } from "../../src/application/buildStatus.ts";
import type { BuildStatus, BuildStatusStore } from "../../src/application/ports.ts";

const memory = (): BuildStatusStore & { saved: Record<string, BuildStatus> } => {
  const saved: Record<string, BuildStatus> = {};
  return { saved, load: async (id) => saved[id], save: async (id, s) => void (saved[id] = s) };
};

describe("recordBuild", () => {
  it("starts a record, keeps startedAt, moves updatedAt and clears an old error", async () => {
    const store = memory();
    const t = (s: number) => () => new Date(Date.UTC(2026, 11, 1, 10, 0, s));
    await recordBuild(store, "p", { status: "starting" }, t(0));
    await recordBuild(store, "p", { status: "failed", error: "boom" }, t(1));
    expect(store.saved.p).toEqual({ status: "failed", error: "boom", startedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:01.000Z" });
    await recordBuild(store, "p", { status: "creating", project: "shop" }, t(2));
    expect(store.saved.p).toEqual({ status: "creating", project: "shop", startedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:00:02.000Z" });
  });

  it("tells active steps from final ones", () => {
    const at = { startedAt: "a", updatedAt: "b" };
    expect(["starting", "creating", "building-phases"].map((status) => isBuildActive({ status, ...at } as BuildStatus))).toEqual([true, true, true]);
    expect(["done", "failed", "waiting-human"].map((status) => isBuildActive({ status, ...at } as BuildStatus))).toEqual([false, false, false]);
    expect(isBuildActive(undefined)).toBe(false);
  });

  it("does not count a running step whose build process is gone, nor a start that never got a process", () => {
    const now = new Date("2026-12-04T10:00:00Z");
    const alive = (pid: number) => pid === 42;
    const rec = (over: Partial<BuildStatus>) => ({ status: "building-phases", startedAt: "x", updatedAt: now.toISOString(), ...over }) as BuildStatus;
    expect(isBuildActive(rec({ pid: 42 }), { isAlive: alive, now })).toBe(true);
    expect(isBuildActive(rec({ pid: 7 }), { isAlive: alive, now })).toBe(false);
    // The panel writes "starting" before the child records its pid: active for a minute, then stale.
    expect(isBuildActive(rec({ status: "starting", updatedAt: "2026-12-04T09:59:30Z" }), { isAlive: alive, now })).toBe(true);
    expect(isBuildActive(rec({ status: "starting", updatedAt: "2026-12-04T09:58:00Z" }), { isAlive: alive, now })).toBe(false);
    expect(isBuildActive(rec({ status: "done", pid: 42 }), { isAlive: alive, now })).toBe(false);
  });
});
