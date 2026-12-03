import type { BuildStatus, BuildStatusStore, BuildStep } from "./ports.ts";

/** The steps during which a build is still running; any other status is final. */
const ACTIVE: readonly BuildStep[] = ["starting", "creating", "building-phases"];

export const isBuildActive = (build: BuildStatus | undefined): boolean => build !== undefined && ACTIVE.includes(build.status);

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
