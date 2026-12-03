import { access, readFile } from "node:fs/promises";
import type { FileProbe } from "../application/ports.ts";

export class FsFileProbe implements FileProbe {
  async exists(path: string): Promise<boolean> {
    return access(path).then(
      () => true,
      () => false,
    );
  }

  async read(path: string): Promise<string | undefined> {
    return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EISDIR") return undefined;
      throw error;
    });
  }
}
