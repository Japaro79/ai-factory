import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LockTimeoutError, type PhaseStateStore } from "../application/ports.ts";
import type { PhaseRunState } from "../domain/phases.ts";

/** One decision of the factory's advice: 2 to 4 options and the index of the recommended one. */
export const adviceDecisionSchema = z
  .object({
    question: z.string().min(1),
    options: z.array(z.object({ label: z.string().min(1), tradeoffs: z.string(), why: z.string() })).min(2).max(4),
    recommended: z.number().int().min(0),
  })
  .refine((d) => d.recommended < d.options.length, "the recommended option must be one of the options");

const adviceSchema = z.object({
  decisions: z.array(adviceDecisionSchema).min(1),
  costUsd: z.number(),
  model: z.string(),
  at: z.string(),
});

const stateSchema = z.object({
  planId: z.string().min(1),
  planVersion: z.number().int().min(1),
  phases: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      status: z.enum(["pending", "running", "merged", "waiting-human", "skipped"]),
      prUrl: z.string().optional(),
      headSha: z.string().optional(),
      supersededPrUrl: z.string().optional(),
      reason: z.string().optional(),
      reasons: z.array(z.string()).optional(),
      answer: z.object({ text: z.string().min(1), reasons: z.array(z.string()), at: z.string() }).optional(),
      advice: adviceSchema.optional(),
      adviceError: z.string().optional(),
      risk: z.enum(["low", "high"]).optional(),
      rounds: z.number().optional(),
      costUsd: z.number().optional(),
      updatedAt: z.string(),
    }),
  ),
});

/**
 * The phase run state in the project: <repo>/.factory/phases.json, written through a temp file and a rename.
 * `update` runs a read-modify-write under <repo>/.factory/phases.json.lock, so processes that change it (a phase run,
 * the panel) never overwrite each other. A holder refreshes the lock's mtime while it works, so only the lock of a holder
 * that died (untouched for `staleLockMs`) is taken over; a lock held by a live one fails after `lockWaitMs`.
 */
export class JsonPhaseStateStore implements PhaseStateStore {
  constructor(private readonly options: { lockWaitMs?: number; staleLockMs?: number } = {}) {}

  async update(repoPath: string, change: (state: PhaseRunState | undefined) => PhaseRunState | undefined | Promise<PhaseRunState | undefined>): Promise<PhaseRunState | undefined> {
    const release = await this.lock(repoPath);
    try {
      const current = await this.load(repoPath);
      const next = await change(current);
      if (next) await this.save(repoPath, next);
      return next ?? current;
    } finally {
      await release();
    }
  }

  private async lock(repoPath: string): Promise<() => Promise<void>> {
    const dir = join(repoPath, ".factory");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "phases.json.lock");
    // Each hold writes its own token, so only its holder releases it and a takeover can tell a stale lock from a new one.
    const token = `${process.pid}-${randomUUID()}`;
    const deadline = Date.now() + (this.options.lockWaitMs ?? 10_000);
    const staleMs = this.options.staleLockMs ?? 30_000;
    // Once the deadline has passed, one last attempt runs before giving up: a takeover that ate the remaining wait must not
    // fail on a lock it has just freed.
    for (let lastAttempt = false; ; ) {
      if (await createLock(file, token)) {
        // The heartbeat keeps a slow but live holder from looking stale; it stops before the release.
        const beat = setInterval(() => void utimes(file, new Date(), new Date()).catch(() => undefined), Math.max(5, Math.floor(staleMs / 4)));
        beat.unref();
        return () => {
          clearInterval(beat);
          return releaseLock(file, token, staleMs);
        };
      }
      await this.takeOverIfStale(file);
      if (lastAttempt) throw new LockTimeoutError(`The phases file is locked by another process (${file}); try again.`);
      if (Date.now() > deadline) {
        lastAttempt = true;
        continue;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /**
   * Removes a lock untouched for `staleLockMs` (its holder died). Takeovers are serialized by a guard file created with
   * "wx", so two waiters never both remove a lock and none moves a lock a third waiter has just created. Under the guard
   * the lock is moved aside and checked (same token as seen, still stale); a lock that fails the check is put back with
   * `link`, which cannot replace a lock someone has created meanwhile.
   */
  private async takeOverIfStale(file: string): Promise<void> {
    const staleMs = this.options.staleLockMs ?? 30_000;
    const staleSince = (path: string) => isStale(path, staleMs);
    if (!(await staleSince(file))) return;
    const guard = guardPath(file);
    if (!(await acquireGuard(guard, staleMs))) return;
    try {
      const seen = await readFile(file, "utf8").catch(() => undefined);
      if (seen === undefined || !(await staleSince(file))) return;
      const moved = `${file}.${randomUUID()}.stale`;
      if (!(await moveAside(file, moved))) return;
      const fresh = (await readFile(moved, "utf8").catch(() => undefined)) !== seen || !(await staleSince(moved));
      if (fresh) await link(moved, file).catch(() => undefined);
      await rm(moved, { force: true });
    } finally {
      await rm(guard, { force: true });
    }
  }

  async save(repoPath: string, state: PhaseRunState): Promise<void> {
    const dir = join(repoPath, ".factory");
    await mkdir(dir, { recursive: true });
    // One temp file per save: concurrent saves in one process (the panel) must not share it.
    const tmp = join(dir, `phases.json.${process.pid}.${randomUUID()}.tmp`);
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await renameRetrying(tmp, join(dir, "phases.json"));
  }

  async load(repoPath: string): Promise<PhaseRunState | undefined> {
    const file = join(repoPath, ".factory", "phases.json");
    const text = await readOptional(file);
    if (text === undefined) return undefined;
    try {
      return stateSchema.parse(JSON.parse(text)) as PhaseRunState;
    } catch (error) {
      throw new Error(`Malformed phases file ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
}

/** The plan id the app was created from, written by the project creator in <repo>/.factory/app.json; undefined when absent. */
export async function readAppPlanId(repoPath: string): Promise<string | undefined> {
  const file = join(repoPath, ".factory", "app.json");
  const text = await readOptional(file);
  if (text === undefined) return undefined;
  try {
    const parsed = z.object({ planId: z.string().min(1).optional() }).parse(JSON.parse(text));
    return parsed.planId;
  } catch (error) {
    throw new Error(`Malformed app file ${file}: ${error instanceof Error ? error.message : error}`);
  }
}

/** Windows reports a lock file being deleted by another process as EPERM, EACCES or EBUSY, not EEXIST: all mean "busy". */
const BUSY = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

/** Creates the lock file with `token` if it does not exist; false when another holder has it. */
async function createLock(file: string, token: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "wx");
  } catch (error) {
    if (BUSY.has((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  try {
    await handle.writeFile(token);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(file, { force: true });
    throw error;
  }
  await handle.close();
  return true;
}

const guardPath = (file: string) => `${file}.takeover`;

async function isStale(path: string, staleMs: number): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return info !== undefined && Date.now() - info.mtimeMs > staleMs;
}

/** Creates the takeover guard; false when another process holds it. A guard whose owner died is abandoned once it is stale. */
async function acquireGuard(guard: string, staleMs: number): Promise<boolean> {
  if (await createLock(guard, "takeover")) return true;
  // The guard is held for milliseconds, so an old one belongs to a dead process and would block every takeover.
  if (await isStale(guard, staleMs)) await rm(guard, { force: true });
  return false;
}

/**
 * Releases the lock only while it still holds our token, under the takeover guard. The only way the lock file can change
 * owner while its holder believes it holds it is a stale takeover, and takeovers run only under that guard; so between
 * the token read and the removal no takeover can run, and the file that was read is the file removed. The file is never
 * moved. If the guard stays busy for about a second the lock is left in place: the heartbeat already stopped, so it goes
 * stale and is taken over later. Nothing is ever deleted without the guard.
 */
async function releaseLock(file: string, token: string, staleMs: number): Promise<void> {
  const guard = guardPath(file);
  const deadline = Date.now() + 1_000;
  while (!(await acquireGuard(guard, staleMs))) {
    if (Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  try {
    if ((await readFile(file, "utf8").catch(() => undefined)) === token) await rm(file, { force: true, maxRetries: 20, retryDelay: 10 });
  } finally {
    await rm(guard, { force: true });
  }
}

/** Renames `from` to a unique name, retrying the busy codes Windows reports while another process touches it; false if it is gone. */
async function moveAside(from: string, to: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await rename(from, to);
      return true;
    } catch (error) {
      if (!BUSY.has((error as NodeJS.ErrnoException).code ?? "")) return false;
      await new Promise((r) => setTimeout(r, 5 + attempt * 2));
    }
  }
  return false;
}

/** Windows refuses a rename onto a file another rename is replacing (EPERM, EACCES, EBUSY); retry it briefly. */
async function renameRetrying(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 50 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        await rm(from, { force: true });
        throw error;
      }
      await new Promise((r) => setTimeout(r, 10 + attempt * 5));
    }
  }
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
