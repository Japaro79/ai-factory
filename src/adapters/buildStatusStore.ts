import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { BuildStatus, BuildStatusStore } from "../application/ports.ts";
import { FACTORY_HOME } from "./projectRegistry.ts";

const buildSchema = z.object({
  status: z.enum(["starting", "creating", "building-phases", "done", "failed", "waiting-human"]),
  project: z.string().optional(),
  dir: z.string().optional(),
  repoUrl: z.string().optional(),
  error: z.string().optional(),
  pid: z.number().int().positive().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
});

/** The build progress next to the plan: <root>/<plan id>/build.json, written through a temp file and a rename. */
export class JsonBuildStatusStore implements BuildStatusStore {
  constructor(private readonly root: string = join(FACTORY_HOME, "plans")) {}

  async save(planId: string, status: BuildStatus): Promise<void> {
    const dir = this.dirFor(planId);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `build.json.${process.pid}.tmp`);
    await writeFile(tmp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
    await rename(tmp, join(dir, "build.json"));
  }

  async load(planId: string): Promise<BuildStatus | undefined> {
    const file = join(this.dirFor(planId), "build.json");
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return buildSchema.parse(JSON.parse(text)) as BuildStatus;
    } catch (error) {
      throw new Error(`Malformed build file ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }

  private dirFor(planId: string): string {
    // Same rule as the plan store: an id never leaves the plans folder.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planId) || planId.includes("..")) throw new Error(`Invalid plan id "${planId}".`);
    return join(this.root, planId);
  }
}
