import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { link as realLink, mkdir, open as realOpen, mkdtemp, readdir, readFile, readFile as realReadFile, rename as realRename, rm, rm as realRm, stat as realStat, utimes, writeFile, writeFile as realWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckStore, STALE_LOCK_MS, type FsOps } from "../../src/checkpoint/store.ts";

let repo: string;
let home: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "factory-store-"));
  home = await mkdtemp(join(tmpdir(), "factory-store-home-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe("CheckStore review state", () => {
  it("keeps each worktree's pending review apart, and shares seals", async () => {
    const wt = join(home, "wt");
    git("worktree", "add", "-q", "--detach", wt);
    const main = new CheckStore(repo, join(home, "check.json"));
    const other = new CheckStore(wt, join(home, "check.json"));
    // Same folder, compared by real path: Windows may name the temp folder by its 8.3 short form in one of them.
    const real = (dir: string) => join(realpathSync.native(join(dir, "..")), "factory-check");
    expect(real(other.dir)).toBe(real(main.dir));
    expect(other.worktreeDir).not.toBe(main.worktreeDir);
    await mkdir(join(repo, "sub"));
    expect(new CheckStore(join(repo, "sub"), join(home, "check.json")).worktreeDir).toBe(main.worktreeDir);

    await main.setPendingReview({ identity: "main" });
    await other.setPendingReview({ identity: "other" });
    expect(await main.pendingReview()).toEqual({ identity: "main" });
    expect(await other.pendingReview()).toEqual({ identity: "other" });
    await main.seal({ identity: "x", lenses: ["proof"], outcome: "approved", advisories: [] });
    expect(await other.isSealed("x")).toBe(true);
  });

  it("writes the pending review without leaving temporary files behind", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await Promise.all(Array.from({ length: 5 }, (_, i) => store.setPendingReview({ n: i })));
    expect(await readdir(store.worktreeDir)).toEqual(["pending.json"]);
  });
});

describe("CheckStore.withLock", () => {
  it("runs one locked section at a time and removes the lock afterwards", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    let inside = 0;
    let most = 0;
    const section = () =>
      store.withLock(async () => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, 30));
        inside--;
      });
    await Promise.all([section(), section(), section()]);
    expect(most).toBe(1);
    expect(existsSync(join(store.worktreeDir, "pending.lock"))).toBe(false);
  });

  it("releases the lock when the section fails", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await expect(store.withLock(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await store.withLock(async () => "next")).toBe("next");
  });

  it("takes over a lock left behind by a process that died, and waits a bounded time for a live one", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    const lock = join(store.worktreeDir, "pending.lock");
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lock, "");
    await expect(store.withLock(async () => "never", 200)).rejects.toThrow(/still updating this review/);

    const old = new Date(Date.now() - STALE_LOCK_MS - 5_000);
    await utimes(lock, old, old);
    expect(await store.withLock(async () => "taken over")).toBe("taken over");
  });
});

const codeError = (code: string) => Object.assign(new Error(`${code}: injected`), { code });
const lockPath = (store: CheckStore) => join(store.worktreeDir, "pending.lock");
const makeStale = async (path: string) => {
  const old = new Date(Date.now() - STALE_LOCK_MS - 5_000);
  await utimes(path, old, old);
};

describe("CheckStore.withLock under contention", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])("waits on %s, which Windows answers for a lock pending deletion, instead of failing", async (code) => {
    let refused = 3;
    const link: FsOps["link"] = async (from, to) => {
      if (refused-- > 0) throw codeError(code);
      return realLink(from, to);
    };
    // Without links the lock falls back to an exclusive create, which Windows refuses the same way.
    const open = (async (...args: Parameters<FsOps["open"]>) => {
      if (refused >= 0) throw codeError(code);
      return realOpen(...args);
    }) as FsOps["open"];
    const store = new CheckStore(repo, join(home, "check.json"), { link, open });
    expect(await store.withLock(async () => "ran")).toBe("ran");
    expect(refused).toBeLessThan(0);
    expect(existsSync(lockPath(store))).toBe(false);
  });

  it("shows the real error when the lock stays unavailable for the whole wait", async () => {
    const fail = async () => {
      throw codeError("EPERM");
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link: fail, open: fail as FsOps["open"] });
    await expect(store.withLock(async () => "never", 150)).rejects.toThrow(/EPERM/);
  });

  it("fails at once on an error that is not about contention", async () => {
    const link: FsOps["link"] = async () => {
      throw codeError("ENOSPC");
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link });
    await expect(store.withLock(async () => "never")).rejects.toThrow(/ENOSPC/);
  });

  it("leaves a lock that another owner now holds when its own section ends", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await store.withLock(async () => {
      // Taken over while this section ran: the file now belongs to someone else.
      await rm(lockPath(store));
      await writeFile(lockPath(store), "someone-else");
    });
    expect(await readFile(lockPath(store), "utf8")).toBe("someone-else");
  });

  it("does not leave the owner's temporary file behind", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    const inside = await store.withLock(async () => readdir(store.worktreeDir));
    expect(inside).toEqual(["pending.lock"]);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("lets only one of several waiters take over the same stale lock, and none of them overlap", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "dead-owner");
    await makeStale(lockPath(store));
    let inside = 0;
    let most = 0;
    let ran = 0;
    const section = () =>
      store.withLock(async () => {
        inside++;
        ran++;
        most = Math.max(most, inside);
        await new Promise((r) => setTimeout(r, 40));
        inside--;
      });
    await Promise.all(Array.from({ length: 5 }, section));
    expect(ran).toBe(5);
    expect(most).toBe(1);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("puts back a live lock that a slower waiter moved when it thought the lock was stale", async () => {
    const store: CheckStore = new CheckStore(repo, join(home, "check.json"), {
      // Between the waiter's look and its rename, the holder released and another command took the lock.
      rename: async (from, to) => {
        if (String(from) === lockPath(store)) {
          await rm(lockPath(store));
          await writeFile(lockPath(store), "fresh-owner");
        }
        return realRename(from, to);
      },
    });
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "dead-owner");
    await makeStale(lockPath(store));
    await expect(store.withLock(async () => "never", 200)).rejects.toThrow(/still updating this review/);
    expect(await readFile(lockPath(store), "utf8")).toBe("fresh-owner");
    expect(await readdir(store.worktreeDir)).toEqual(["pending.lock"]);
  });

  it("looks at the lock again before moving it, because the waiter before it may have replaced the stale one", async () => {
    let looks = 0;
    let moves = 0;
    const store: CheckStore = new CheckStore(repo, join(home, "check.json"), {
      // The first look at the lock saw the old, stale file; by the time this waiter holds the guard it is a live one.
      stat: (async (path: string) => {
        const real = await realStat(path);
        if (path === lockPath(store) && looks++ === 0) return { ...real, mtimeMs: Date.now() - STALE_LOCK_MS - 5_000 };
        return real;
      }) as FsOps["stat"],
      rename: async (from, to) => {
        if (String(from) === lockPath(store)) moves++;
        return realRename(from, to);
      },
    });
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "fresh-owner");
    await expect(store.withLock(async () => "never", 200)).rejects.toThrow(/still updating this review/);
    expect(moves).toBe(0);
    expect(await readFile(lockPath(store), "utf8")).toBe("fresh-owner");
  });

  it("does not take over while another waiter is taking over", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "dead-owner");
    await makeStale(lockPath(store));
    await writeFile(`${lockPath(store)}.takeover`, "other-waiter");
    await expect(store.withLock(async () => "never", 200)).rejects.toThrow(/still updating this review/);
    expect(await readFile(lockPath(store), "utf8")).toBe("dead-owner");
  });

  it("keeps every update when several processes lock the same worktree", async () => {
    const counter = join(home, "counter");
    await writeFile(counter, "0");
    const run = (rounds: number) =>
      new Promise<number | null>((resolve) => {
        const worker = join(import.meta.dirname, "fixtures", "lock-worker.ts");
        spawn(process.execPath, ["--import", "tsx", worker, repo, counter, String(rounds)], { stdio: "ignore" }).on("exit", resolve);
      });
    expect(await Promise.all([run(5), run(5), run(5)])).toEqual([0, 0, 0]);
    expect(await readFile(counter, "utf8")).toBe("15");
  }, 60_000);
});

describe("CheckStore atomic writes", () => {
  it("removes its temporary file when the write fails", async () => {
    const store = new CheckStore(repo, join(home, "check.json"), {
      writeFile: async (path, data, options) => {
        await realWriteFile(path, "partial", options as never);
        throw codeError("ENOSPC");
      },
    });
    await expect(store.setPendingReview({ n: 1 })).rejects.toThrow(/ENOSPC/);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("reports review state an older version left in the shared folder, and reads none of it", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    expect(await store.legacyState()).toEqual([]);
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "pending.json"), '{"identity":"old"}');
    await writeFile(join(store.dir, "open.json"), '{"identity":"old"}');
    expect(await store.legacyState()).toEqual(["pending.json", "open.json"]);
    expect(await store.pendingReview()).toBeUndefined();
    expect(await store.openCorrection()).toBeUndefined();
  });
});

describe("CheckStore.withLock hardening", () => {
  it("removes the lock's temporary file when its write fails", async () => {
    const store = new CheckStore(repo, join(home, "check.json"), {
      writeFile: async (path, data, options) => {
        await realWriteFile(path, "partial", options as never);
        throw codeError("ENOSPC");
      },
    });
    await expect(store.withLock(async () => "never")).rejects.toThrow(/ENOSPC/);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("is not wedged by one EBUSY removing the temporary file", async () => {
    let failed = false;
    const store = new CheckStore(repo, join(home, "check.json"), {
      rm: (async (path: string, options?: object) => {
        if (String(path).endsWith(".tmp") && !failed) {
          failed = true;
          throw codeError("EBUSY");
        }
        return realRm(path, options);
      }) as FsOps["rm"],
    });
    expect(await store.withLock(async () => "ran")).toBe("ran");
    expect(failed).toBe(true);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it.each(["EPERM", "EISDIR", "ENOTSUP", "ENOSYS"])("locks without hard links (%s), one waiter at a time", async (code) => {
    const link: FsOps["link"] = async () => {
      throw codeError(code);
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link });
    let inside = 0;
    let most = 0;
    const section = () =>
      store.withLock(async () => {
        inside++;
        most = Math.max(most, inside);
        expect(await readFile(lockPath(store), "utf8")).toMatch(/^\d+\./);
        await new Promise((r) => setTimeout(r, 30));
        inside--;
      });
    await Promise.all([section(), section(), section()]);
    expect(most).toBe(1);
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("releases only its own lock when there are no hard links", async () => {
    const link: FsOps["link"] = async () => {
      throw codeError("ENOTSUP");
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link });
    await store.withLock(async () => {
      await rm(lockPath(store));
      await writeFile(lockPath(store), "someone-else");
    });
    expect(await readFile(lockPath(store), "utf8")).toBe("someone-else");
  });

  it("takes over a stale lock when there are no hard links", async () => {
    const link: FsOps["link"] = async () => {
      throw codeError("ENOSYS");
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link });
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "");
    await makeStale(lockPath(store));
    expect(await store.withLock(async () => "taken over")).toBe("taken over");
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("does not treat every error as contention: an unrelated one fails well before the wait ends", async () => {
    const link: FsOps["link"] = async () => {
      throw codeError("EIO");
    };
    const store = new CheckStore(repo, join(home, "check.json"), { link });
    const started = Date.now();
    await expect(store.withLock(async () => "never", 5_000)).rejects.toThrow(/EIO/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("never overwrites a lock a third command created while a live one was being put back", async () => {
    let once = true;
    const store: CheckStore = new CheckStore(repo, join(home, "check.json"), {
      rename: async (from, to) => {
        if (String(from) === lockPath(store) && once) {
          await rm(lockPath(store));
          await writeFile(lockPath(store), "fresh-owner");
        }
        return realRename(from, to);
      },
      // After the live lock was moved away and looked at, a third command takes the free name.
      stat: (async (path: string) => {
        const real = await realStat(path);
        if (String(path).endsWith(".stale") && once) {
          once = false;
          await writeFile(lockPath(store), "third-owner");
        }
        return real;
      }) as FsOps["stat"],
    });
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "dead-owner");
    await makeStale(lockPath(store));
    await expect(store.withLock(async () => "never", 200)).rejects.toThrow(/still updating this review/);
    expect(await readFile(lockPath(store), "utf8")).toBe("third-owner");
  });

  it("removes a takeover guard that outlived the stale age, so the lock can be taken over", async () => {
    const store = new CheckStore(repo, join(home, "check.json"));
    await mkdir(store.worktreeDir, { recursive: true });
    await writeFile(lockPath(store), "dead-owner");
    await writeFile(`${lockPath(store)}.takeover`, "dead-waiter");
    await makeStale(lockPath(store));
    await makeStale(`${lockPath(store)}.takeover`);
    expect(await store.withLock(async () => "taken over", 2_000)).toBe("taken over");
    expect(await readdir(store.worktreeDir)).toEqual([]);
  });

  it("retries a transient failure reading the lock before releasing it", async () => {
    let failed = 0;
    const store = new CheckStore(repo, join(home, "check.json"), {
      readFile: (async (path: string, options?: never) => {
        if (String(path).endsWith("pending.lock") && failed++ < 1) throw codeError("EBUSY");
        return realReadFile(path, options);
      }) as FsOps["readFile"],
    });
    await store.withLock(async () => undefined);
    expect(failed).toBeGreaterThan(0);
    expect(existsSync(lockPath(store))).toBe(false);
  });
});
