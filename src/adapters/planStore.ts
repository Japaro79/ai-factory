import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PlanStore } from "../application/ports.ts";
import { deliverySchema } from "../config.ts";
import { PLATFORMS, renderPlanMarkdown, type PlanRecord } from "../domain/plan.ts";
import { FACTORY_HOME } from "./projectRegistry.ts";

/** The plan shape: the planner's answer and every stored version are validated with it. */
export const planSchema = z.object({
  summary: z.string().min(1),
  platform: z.enum(PLATFORMS),
  stack: z.object({ name: z.string().min(1), reason: z.string().min(1) }),
  features: z.array(z.object({ name: z.string().min(1), description: z.string() })),
  data: z.array(z.object({ name: z.string().min(1), fields: z.array(z.string()) })),
  phases: z.array(z.object({ id: z.string().min(1), title: z.string().min(1), goal: z.string(), tasks: z.array(z.string()) })),
  risks: z.array(z.string()),
  /** Optional, so every plan stored before it existed still loads. Same shape as the project config's `delivery`. */
  delivery: deliverySchema.optional(),
});

const recordSchema = z.object({
  id: z.string().min(1),
  idea: z.string(),
  platform: z.enum(PLATFORMS),
  status: z.enum(["draft", "approved"]),
  versions: z.array(z.object({ version: z.number().int().min(1), plan: planSchema, request: z.string(), createdAt: z.string() })).min(1),
  approvedVersion: z.number().int().min(1).optional(),
});

/** Plans on disk: <root>/<id>/plan.json (the whole record) and <root>/<id>/v<N>.md for every version. */
export class JsonPlanStore implements PlanStore {
  constructor(private readonly root: string = join(FACTORY_HOME, "plans")) {}

  async save(record: PlanRecord): Promise<void> {
    const dir = this.dirFor(record.id);
    await mkdir(dir, { recursive: true });
    for (const v of record.versions) {
      // A version file is written once and never overwritten ("wx" fails when it exists).
      await writeFile(join(dir, `v${v.version}.md`), renderPlanMarkdown(record, v.version), { encoding: "utf8", flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const tmp = join(dir, `plan.json.${process.pid}.tmp`);
    await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(tmp, join(dir, "plan.json"));
  }

  async load(id: string): Promise<PlanRecord | undefined> {
    const file = join(this.dirFor(id), "plan.json");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return recordSchema.parse(JSON.parse(text));
    } catch (error) {
      throw new Error(`Malformed plan file ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }

  async list(): Promise<PlanRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: PlanRecord[] = [];
    for (const name of names.sort()) {
      const record = await this.load(name);
      if (record) records.push(record);
    }
    return records;
  }

  private dirFor(id: string): string {
    // Ids come from planId; anything else (separators, dots) never leaves the plans folder.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes("..")) throw new Error(`Invalid plan id "${id}".`);
    return join(this.root, id);
  }
}
