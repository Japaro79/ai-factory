import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, link, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FACTORY_HOME } from "../adapters/projectRegistry.ts";

export const DEFAULT_GLOBAL_SETTINGS = join(FACTORY_HOME, "check.json");

/** The git call that decides whether a folder is inside a repository (a bare one and the git directory included). */
export const COMMON_DIR_ARGS = ["rev-parse", "--git-common-dir"];

export interface Seal {
  identity: string;
  lenses: string[];
  outcome: "approved";
  advisories: unknown[];
  /** The identity this one corrected, when it was approved after the one allowed correction. */
  corrects?: string;
  sealedAt?: string;
}

export interface Mode {
  on: boolean;
  decidedBy: "default" | "global" | "repo";
}

/** The effective mode from the two switches: an explicit "off" anywhere wins; then an explicit "on"; nobody choosing means on. */
export function resolveMode(repo?: string, global?: string): Mode {
  if (repo === "off") return { on: false, decidedBy: "repo" };
  if (global === "off") return { on: false, decidedBy: "global" };
  if (repo === "on") return { on: true, decidedBy: "repo" };
  if (global === "on") return { on: true, decidedBy: "global" };
  return { on: true, decidedBy: "default" };
}

const readJson = async <T>(path: string): Promise<T | undefined> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return undefined;
  }
};

/** The global switch of a settings file, undefined when the file is missing, unreadable or sets none. */
export async function readGlobalMode(file: string): Promise<string | undefined> {
  return (await readJson<{ mode?: string }>(file))?.mode;
}

/** Stores the global switch, keeping every other key of the settings file. */
export async function writeGlobalMode(file: string, mode: "on" | "off"): Promise<void> {
  const current = (await readJson<Record<string, unknown>>(file)) ?? {};
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...current, mode }, null, 2) + "\n");
}

/** How long a command waits for another one updating the same worktree's review, and when a lock counts as abandoned. */
export const LOCK_WAIT_MS = 10_000;
export const STALE_LOCK_MS = 60_000;
const LOCK_FILE = "pending.lock";

/** The file operations the lock and the atomic writes use; tests replace single ones to force an interleaving. */
export interface FsOps {
  link: typeof link;
  open: typeof open;
  readFile: typeof readFile;
  rename: typeof rename;
  rm: typeof rm;
  stat: typeof stat;
  writeFile: typeof writeFile;
}
const REAL_OPS: FsOps = { link, open, readFile, rename, rm, stat, writeFile };

/**
 * Codes that mean "not now" rather than "never". On Windows a file pending deletion, or one another process has open,
 * answers EPERM, EACCES or EBUSY instead of EEXIST.
 */
const TRANSIENT = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
/** Codes of a failed hard link that mean links are not available here (or, on Windows, contention: the fallback tells). */
const NO_LINKS = new Set(["EPERM", "EISDIR", "ENOTSUP", "ENOSYS"]);
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * Checkpoint's records for one repository: seals of approved changes, the open correction, the pending review and the
 * files its subagent tasks read, session baselines and the per-repository switch. They live in the git directory, so
 * they are never committed. Seals, the switch and sessions are shared by every worktree; the review in progress is
 * kept per worktree (see `worktreeDir`).
 */
export class CheckStore {
  readonly dir: string;
  private readonly fs: FsOps;
  private worktree?: string;

  constructor(
    private readonly repoRoot: string,
    private readonly globalSettings: string = DEFAULT_GLOBAL_SETTINGS,
    ops: Partial<FsOps> = {},
  ) {
    const common = execFileSync("git", COMMON_DIR_ARGS, { cwd: repoRoot, encoding: "utf8" }).trim();
    this.dir = join(resolve(repoRoot, common), "factory-check");
    this.fs = { ...REAL_OPS, ...ops };
  }

  /**
   * The folder of the review in progress in this worktree: the pending review, the open correction, the files their
   * subagent tasks read and the lock. Each worktree freezes its own change, so a review started in one worktree must
   * never replace one waiting in another. The open correction lives here too: two worktrees can each reach
   * `correction_required` and wait for their own `confirm` at the same time, and a shared `open.json` would let the
   * second one discard the first. The key is a short hash of the worktree's absolute top-level path.
   */
  get worktreeDir(): string {
    if (this.worktree === undefined) {
      let top = "";
      try {
        top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: this.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        // Outside a worktree (inside the git directory, a bare repository) the folder itself is the key.
      }
      const key = createHash("sha256").update(resolve(this.repoRoot, top || ".")).digest("hex").slice(0, 16);
      this.worktree = join(this.dir, "pending", key);
    }
    return this.worktree;
  }

  /** Writes through a temporary file in the same folder and a rename, so a reader never sees half a record. */
  private async writeAtomic(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await this.fs.writeFile(temp, content);
      // On Windows, a rename over a file another process is reading fails for a moment; retry briefly before giving up.
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.fs.rename(temp, path);
        } catch (error) {
          const code = codeOf(error);
          if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
          await sleep(25);
        }
      }
    } catch (error) {
      // A failed write or rename must not leave its temporary file behind.
      await this.fs.rm(temp, { force: true });
      throw error;
    }
  }

  private async write(name: string, content: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, name), content);
  }

  /**
   * Runs `fn` while holding this worktree's lock, so each read-modify-write of its pending review or open correction
   * starts from the result of the one before. The lock is a file created whole (its owner token is written to a
   * temporary file that is then hard-linked into place, so it never exists empty) and removed when `fn` ends, but only
   * while it still holds this call's token. A lock older than STALE_LOCK_MS was left by a process that died; see
   * `takeOver`.
   */
  async withLock<T>(fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
    const lock = join(this.worktreeDir, LOCK_FILE);
    await mkdir(this.worktreeDir, { recursive: true });
    const deadline = Date.now() + waitMs;
    const token = `${process.pid}.${randomUUID()}`;
    for (;;) {
      const busy = await this.create(lock, token);
      if (!busy) break;
      const age = await this.fs.stat(lock).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0,
      );
      if (age > STALE_LOCK_MS) {
        if (await this.takeOver(lock)) continue;
      }
      if (Date.now() >= deadline) {
        // EEXIST means a live holder; any other code that lasted the whole wait is the real problem, so show it.
        if (codeOf(busy) !== "EEXIST") throw busy;
        throw new Error("Another factory check command is still updating this review; try again in a moment.");
      }
      await sleep(20 + Math.floor(Math.random() * 30));
    }
    try {
      return await fn();
    } finally {
      await this.release(lock, token);
    }
  }

  /**
   * Creates `path` holding `token`, atomically and never over an existing file. Returns the transient error when it is
   * held. Where hard links are not available (the link fails with EPERM, EISDIR, ENOTSUP or ENOSYS) it falls back to an
   * exclusive create, whose file is empty for a moment; that is as before and takeover and release both cope with it.
   */
  private async create(path: string, token: string): Promise<Error | undefined> {
    const temp = `${path}.${token}.tmp`;
    try {
      await this.fs.writeFile(temp, token);
      try {
        await this.fs.link(temp, path);
        return undefined;
      } catch (error) {
        const code = codeOf(error) ?? "";
        if (NO_LINKS.has(code)) return await this.createExclusive(path, token);
        if (!TRANSIENT.has(code)) throw error;
        return error as Error;
      }
    } finally {
      await this.discard(temp);
    }
  }

  private async createExclusive(path: string, token: string): Promise<Error | undefined> {
    let handle;
    try {
      handle = await this.fs.open(path, "wx");
    } catch (error) {
      if (!TRANSIENT.has(codeOf(error) ?? "")) throw error;
      return error as Error;
    }
    try {
      await handle.writeFile(token);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await this.discard(path);
      throw error;
    }
    await handle.close();
    return undefined;
  }

  /** Removes a file of ours, trying a few times and never failing: a leftover temporary file must not wedge the lock. */
  private async discard(path: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.fs.rm(path, { force: true });
      } catch {
        await sleep(20);
      }
    }
  }

  /** Removes the lock only while it still holds this owner's token: a lock taken over meanwhile belongs to someone else. */
  private async release(path: string, token: string): Promise<void> {
    let held: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        held = await this.fs.readFile(path, "utf8");
        break;
      } catch (error) {
        if (codeOf(error) === "ENOENT") return;
        await sleep(20); // a transient failure (a Windows sharing violation) must not leave the lock behind
      }
    }
    if (held === token) await this.fs.rm(path, { force: true, maxRetries: 10, retryDelay: 20 });
  }

  /**
   * Removes a lock that looked abandoned. Several waiters can see the same one, and a slow holder can release it and
   * another waiter take it between that look and the removal, so the takeover is serialized by its own short-lived
   * lock and never deletes by name: it renames the lock to a name nobody else uses, checks that what it moved really is
   * stale, and puts it back (a link, which never overwrites) when it moved a live one. True when the lock is gone or no longer stale, so the caller can try to create it again at once.
   */
  private async takeOver(lock: string): Promise<boolean> {
    const guard = `${lock}.takeover`;
    const token = `${process.pid}.${randomUUID()}`;
    const guardBusy = await this.create(guard, token);
    if (guardBusy) {
      // The guard lives for a few calls; one that outlived the stale age belonged to a process that died.
      const age = await this.fs.stat(guard).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > STALE_LOCK_MS) await this.fs.rm(guard, { force: true });
      return false;
    }
    try {
      // Look again now that no other takeover can run: the waiter before us may already have replaced the stale lock.
      const current = await this.fs.stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (current <= STALE_LOCK_MS) return true;
      const moved = `${lock}.${token}.stale`;
      try {
        await this.fs.rename(lock, moved);
      } catch {
        return false; // gone already, or still pending deletion: the next attempt looks again
      }
      const age = await this.fs.stat(moved).then((s) => Date.now() - s.mtimeMs, () => 0);
      const stale = age > STALE_LOCK_MS;
      if (!stale) await this.fs.link(moved, lock).catch(() => undefined);
      await this.fs.rm(moved, { force: true });
      return stale;
    } finally {
      await this.release(guard, token);
    }
  }

  async isSealed(identity: string): Promise<boolean> {
    return (await this.seals()).some((s) => s.identity === identity);
  }

  async seals(): Promise<Seal[]> {
    const text = await readFile(join(this.dir, "seals.jsonl"), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Seal];
        } catch {
          return [];
        }
      });
  }

  async seal(seal: Seal): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, "seals.jsonl"), JSON.stringify({ ...seal, sealedAt: seal.sealedAt ?? new Date().toISOString() }) + "\n");
  }

  /**
   * Stores what a seal covered, as `receipts/<identity>.json` in the shared folder, beside `seals.jsonl` but apart from
   * it so the seal lines keep their shape. Written atomically after the seal; identities are hexadecimal hashes.
   */
  async writeReceipt(receipt: { identity: string }): Promise<void> {
    if (!/^[0-9a-f]+$/i.test(receipt.identity)) throw new Error(`not a change identity: ${receipt.identity}`);
    await this.writeAtomic(join(this.dir, "receipts", `${receipt.identity}.json`), JSON.stringify(receipt, null, 2) + "\n");
  }

  /** The receipt of exactly this identity, if one was written. */
  async receipt<T>(identity: string): Promise<T | undefined> {
    if (!/^[0-9a-f]+$/i.test(identity)) return undefined;
    return readJson<T>(join(this.dir, "receipts", `${identity}.json`));
  }

  /** The identities that have a receipt. */
  async receiptIds(): Promise<string[]> {
    const names = await readdir(join(this.dir, "receipts")).catch(() => [] as string[]);
    return names.filter((n) => /^[0-9a-f]+\.json$/i.test(n)).map((n) => n.slice(0, -".json".length));
  }

  async mode(): Promise<Mode> {
    const { repo, global } = await this.scopes();
    return resolveMode(repo, global);
  }

  /** The raw value of each switch (the per-repository file and the global settings file); unset is undefined. */
  async scopes(): Promise<{ repo?: string; global?: string }> {
    const repo = (await readFile(join(this.dir, "mode"), "utf8").catch(() => "")).trim();
    return { repo: repo || undefined, global: await readGlobalMode(this.globalSettings) };
  }

  async setMode(mode: "on" | "off", scope: "global" | "repo"): Promise<void> {
    if (scope === "repo") return this.write("mode", `${mode}\n`);
    return writeGlobalMode(this.globalSettings, mode);
  }

  /**
   * Review state an older version kept in the shared folder (`pending.json`, `open.json`), before each worktree got its
   * own. It is not read and not migrated: it names no worktree, and moving it could hand one worktree's review to
   * another. Returns the names still there, so a command can say so instead of "nothing waiting".
   */
  async legacyState(): Promise<string[]> {
    const found: string[] = [];
    for (const name of ["pending.json", "open.json"]) if (await stat(join(this.dir, name)).then(() => true, () => false)) found.push(name);
    return found;
  }

  /** The correction a review in this worktree asked for, waiting for `factory check confirm`. */
  async openCorrection<T>(): Promise<T | undefined> {
    return readJson<T>(join(this.worktreeDir, "open.json"));
  }

  async setOpenCorrection(value: unknown | undefined): Promise<void> {
    if (value === undefined) return this.removeFiles("open.json");
    await this.writeAtomic(join(this.worktreeDir, "open.json"), JSON.stringify(value, null, 2) + "\n");
  }

  /** The review in this worktree waiting for its subagents' results through `factory check capture`. */
  async pendingReview<T>(): Promise<T | undefined> {
    return readJson<T>(join(this.worktreeDir, "pending.json"));
  }

  async setPendingReview(value: unknown | undefined): Promise<void> {
    if (value === undefined) return this.removeFiles("pending.json");
    await this.writeAtomic(join(this.worktreeDir, "pending.json"), JSON.stringify(value, null, 2) + "\n");
  }

  /** The commit gate review in this worktree waiting for its check-gate result through `factory gate capture`. */
  async pendingGate<T>(): Promise<T | undefined> {
    return readJson<T>(join(this.worktreeDir, "gate-pending.json"));
  }

  async setPendingGate(value: unknown | undefined): Promise<void> {
    if (value === undefined) return this.removeFiles("gate-pending.json");
    await this.writeAtomic(join(this.worktreeDir, "gate-pending.json"), JSON.stringify(value, null, 2) + "\n");
  }

  /** Writes a file a subagent task in this worktree reads (the frozen change, a correction) and returns its path. */
  async writeTaskFile(name: string, content: string): Promise<string> {
    const path = join(this.worktreeDir, name);
    await this.writeAtomic(path, content);
    return path;
  }

  /** Removes files of this worktree's review by name. */
  async removeFiles(...names: string[]): Promise<void> {
    for (const name of names) await rm(join(this.worktreeDir, name), { force: true });
  }

  /** Identity of the change that was already there when a session started, and whether it was reminded about. */
  async session(id: string): Promise<{ baseline?: string; reminded?: string } | undefined> {
    return readJson(join(this.dir, "sessions", `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`));
  }

  async setSession(id: string, value: { baseline?: string; reminded?: string }): Promise<void> {
    await mkdir(join(this.dir, "sessions"), { recursive: true });
    await writeFile(join(this.dir, "sessions", `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.json`), JSON.stringify(value) + "\n");
  }
}
