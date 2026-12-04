import type { BuildStatus, BuildStatusStore, BuildStep } from "./ports.ts";

/** The steps during which a build is still running; any other status is final. */
const ACTIVE: readonly BuildStep[] = ["starting", "creating", "building-phases"];

/** How long a "starting" record with no build process yet counts as running: the panel writes it just before it spawns. */
const START_GRACE_MS = 60_000;

/**
 * Whether a build is still running: an active step whose process is alive. Without a pid (the panel's "starting" record,
 * written before the child records its own), it counts as running only for a short grace period.
 */
export function isBuildActive(build: BuildStatus | undefined, opts: { isAlive?: (pid: number) => boolean; now?: Date } = {}): boolean {
  if (build === undefined || !ACTIVE.includes(build.status)) return false;
  if (build.pid !== undefined) return opts.isAlive ? opts.isAlive(build.pid) : true;
  const now = (opts.now ?? new Date()).getTime();
  return now - Date.parse(build.updatedAt) < START_GRACE_MS || Number.isNaN(Date.parse(build.updatedAt));
}

/** Whether a process exists; signal 0 only checks. EPERM means it exists but belongs to someone else. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export type BuildPatch = Partial<Omit<BuildStatus, "startedAt" | "updatedAt">>;

/** Applies `patch` to the plan's build record: `startedAt` is kept, `updatedAt` moves, and an old error is cleared unless the patch sets one. */
export async function recordBuild(store: BuildStatusStore, planId: string, patch: BuildPatch, now: () => Date = () => new Date()): Promise<BuildStatus> {
  const at = now().toISOString();
  const current = await store.load(planId);
  const next: BuildStatus = { ...current, error: undefined, ...patch, status: patch.status ?? current?.status ?? "starting", startedAt: current?.startedAt ?? at, updatedAt: at };
  if (next.error === undefined) delete next.error;
  await store.save(planId, next);
  return next;
}
