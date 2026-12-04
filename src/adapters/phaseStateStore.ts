import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

/** The phase run state in the project: <repo>/.factory/phases.json, written through a temp file and a rename. */
export class JsonPhaseStateStore implements PhaseStateStore {
  async save(repoPath: string, state: PhaseRunState): Promise<void> {
    const dir = join(repoPath, ".factory");
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `phases.json.${process.pid}.tmp`);
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, join(dir, "phases.json"));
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

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
