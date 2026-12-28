import { spawn } from "node:child_process";

/** How far git looks for a NUL byte when it decides that a file is binary. */
const SNIFF_BYTES = 8000;

/**
 * A real image: the signature of any supported format, whatever the extension, and a NUL byte where git looks for one,
 * so that code starting with a text signature ("GIF89a=1;...") is not taken for a picture.
 */
export function isRealImage(prefix: Buffer): boolean {
  const head = prefix.subarray(0, 12).toString("latin1");
  const signature = /^(\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|RIFF[\s\S]{4}WEBP|[\s\S]{4}ftyp(avif|avis|hei[cx]|mif1)|BM[\s\S]{4}\0{4}|II\*\0|MM\0\*)/.test(head);
  return signature && prefix.subarray(0, SNIFF_BYTES).includes(0);
}

export interface BlobInfo {
  size: number;
  image: boolean;
}

/** Parses `git cat-file --batch` output as it arrives, keeping only the start of each blob. */
export function batchReader() {
  const blobs = new Map<string, BlobInfo>();
  let header = "";
  let blob: { id: string; size: number; left: number; prefix: Buffer[]; kept: number } | undefined;
  return {
    push(chunk: Buffer): void {
      let at = 0;
      while (at < chunk.length) {
        if (!blob) {
          const end = chunk.indexOf(10, at);
          header += chunk.toString("latin1", at, end === -1 ? chunk.length : end);
          if (end === -1) return;
          at = end + 1;
          const match = /^([0-9a-f]+) (?:missing|\w+ (\d+))$/.exec(header);
          if (!match) throw new Error(`git cat-file printed an unexpected line: ${header}`);
          header = "";
          if (match[2] === undefined) blobs.set(match[1]!, { size: 0, image: false });
          // `left` counts the newline that follows the content.
          else blob = { id: match[1]!, size: Number(match[2]), left: Number(match[2]) + 1, prefix: [], kept: 0 };
          continue;
        }
        const taken = Math.min(blob.left, chunk.length - at);
        const keep = Math.min(taken, SNIFF_BYTES - blob.kept, blob.size - blob.kept);
        if (keep > 0) {
          blob.prefix.push(Buffer.from(chunk.subarray(at, at + keep)));
          blob.kept += keep;
        }
        blob.left -= taken;
        at += taken;
        if (blob.left === 0) {
          blobs.set(blob.id, { size: blob.size, image: isRealImage(Buffer.concat(blob.prefix)) });
          blob = undefined;
        }
      }
    },
    result(): Map<string, BlobInfo> {
      if (blob || header) throw new Error("git cat-file output ended in the middle of a blob.");
      return blobs;
    },
  };
}

/** The size of each blob and whether it is a real image, read with one `git cat-file --batch` process. */
export function inspectBlobs(cwd: string, ids: string[]): Promise<Map<string, BlobInfo>> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd });
    const reader = batchReader();
    const fail = (error: unknown) => {
      child.kill();
      reject(error);
    };
    let stderr = "";
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        reader.push(chunk);
      } catch (error) {
        fail(error);
      }
    });
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new Error(`git cat-file failed (exit ${code}): ${stderr.trim()}`);
        const blobs = reader.result();
        if (ids.some((id) => !blobs.has(id))) throw new Error("git cat-file did not answer for every blob.");
        resolve(blobs);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(ids.map((id) => `${id}\n`).join(""));
  });
}
