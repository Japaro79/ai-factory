import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PhaseStateStore } from "../application/ports.ts";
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
 * the panel) never overwrite each other; a lock older than `staleLockMs` is taken over, a held one fails after `lockWaitMs`.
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
    const deadline = Date.now() + (this.options.lockWaitMs ?? 10_000);
    for (;;) {
      try {
        const handle = await open(file, "wx");
        await handle.writeFile(String(process.pid));
        await handle.close();
        return () => rm(file, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const held = await stat(file).catch(() => undefined);
      if (held && Date.now() - held.mtimeMs > (this.options.staleLockMs ?? 30_000)) {
        await rm(file, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`The phases file is locked by another process (${file}); try again.`);
      await new Promise((r) => setTimeout(r, 20));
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
