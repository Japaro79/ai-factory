import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ProjectFiles } from "../application/ports.ts";

/** The new project's folder on the local disk; a write can never leave it. */
export class FsProjectFiles implements ProjectFiles {
  async exists(dir: string): Promise<boolean> {
    return stat(dir).then(() => true, () => false);
  }

  async isEmptyDir(dir: string): Promise<boolean> {
    try {
      return (await readdir(dir)).length === 0;
    } catch {
      return false; // missing, or a file: not an empty folder
    }
  }

  async write(dir: string, relativePath: string, content: string): Promise<void> {
    const target = resolve(dir, relativePath);
    const inside = relative(resolve(dir), target);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`Refusing to write outside the project: ${relativePath}`);
    await mkdir(dirname(join(dir, relativePath)), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}
