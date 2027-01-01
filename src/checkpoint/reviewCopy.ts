import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { EDITED_COPY, isSensitivePath, SENSITIVE_FILE, sensitiveFiles, withheldLine, withheldNote, type SensitiveFiles } from "./candidate.ts";

const run = promisify(execFile);

/** A file above this is not searched for secrets, so it is withheld. */
const MAX_CHECKED_BYTES = 64 * 1024 * 1024;
const MAX_PARALLEL_FILES = 16;

/** Paths are bytes: a name that is not UTF-8 could not be opened by its text. */
const inside = (folder: Buffer, name: Buffer) => Buffer.concat([folder, Buffer.from("/"), name]);

/** Every regular file under a folder. */
async function filesOf(folder: Buffer, found: Buffer[] = []): Promise<Buffer[]> {
  for (const entry of await readdir(folder, { withFileTypes: true, encoding: "buffer" })) {
    const path = inside(folder, entry.name);
    if (entry.isDirectory()) await filesOf(path, found);
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** Replaces with a note a file that is an edited copy of a sensitive one, or the lines of it that hold a secret. */
async function withhold(file: Buffer, content: SensitiveFiles["content"]): Promise<void> {
  if ((await stat(file)).size > MAX_CHECKED_BYTES) return writeFile(file, `${withheldNote("too large to look for secrets in it")}\n`);
  const lines = (await readFile(file, "utf8")).split("\n");
  const edited = content.copyOf(lines);
  if (edited !== undefined) return writeFile(file, `${withheldNote(EDITED_COPY, edited)}\n`);
  const originals = lines.map((line) => content.secretIn(line));
  if (originals.every((original) => original === undefined)) return;
  await writeFile(file, lines.map((line, i) => (originals[i] === undefined ? line : withheldLine(originals[i]))).join("\n"));
}

/**
 * Writes the files of a commit into `target` for reviewers to read, with a note in place of sensitive files, of their
 * copies, exact or edited, and of any line that holds one of their secrets. Sensitive files of `others` count too. Files
 * git ignores are not there, and a symbolic link is a text file with its target, so none leads out of the copy.
 */
export async function writeReviewCopy(root: string, commit: string, target: string, others: string[] = []): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "factory-review-git-"));
  const git = async (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env, input = "") => {
    // Paths go through as latin1, so that a name that is not UTF-8 keeps its bytes.
    const running = run("git", args, { cwd, env, maxBuffer: Infinity, encoding: "latin1" });
    running.child.stdin!.on("error", () => {}); // git's own failure says why
    running.child.stdin!.end(input, "latin1");
    return (await running).stdout;
  };
  try {
    const tree = (await git(root, ["rev-parse", "--verify", `${commit}^{tree}`])).trim();
    const { ids, content } = await sensitiveFiles(root, [tree, ...others]);
    const withheld = new Map<string, string>();
    const blobs = new Map<string, string>();
    for (const entry of (await git(root, ["ls-tree", "-r", "-z", "--full-tree", tree])).split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const raw = entry.slice(tab + 1);
      const [, type, id] = entry.slice(0, tab).split(" ");
      const original = ids.get(id!);
      if (isSensitivePath(Buffer.from(raw, "latin1").toString("utf8"))) withheld.set(raw, withheldNote(SENSITIVE_FILE));
      else if (original !== undefined) withheld.set(raw, withheldNote("its content is that of a sensitive file", original));
      else if (type === "blob") blobs.set(raw, id!);
    }

    // A repository of its own over the same objects. Filters live in the configuration, and git-crypt's would write
    // decrypted files here: this one has no configuration of the user, nor their index.
    const clean = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(scratch, "no-config"), GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "" };
    const format = (await git(root, ["rev-parse", "--show-object-format"])).trim();
    const objects = resolve(root, Buffer.from(await git(root, ["rev-parse", "--git-path", "objects"]), "latin1").toString("utf8").replace(/\r?\n$/, ""));
    await git(scratch, ["init", "-q", "--bare", "--template=", `--object-format=${format}`, "."], clean);
    await mkdir(target, { recursive: true });
    const env = { ...clean, GIT_DIR: scratch, GIT_WORK_TREE: target, GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: objects };
    const options = ["-c", "core.bare=false", "-c", "core.symlinks=false", "-c", "core.longpaths=true"];
    const found = await git(target, ["cat-file", "--batch-check"], env, [...new Set(blobs.values())].map((id) => `${id}\n`).join(""));
    const missing = new Set(found.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]!));
    for (const [raw, id] of blobs) if (missing.has(id)) withheld.set(raw, "(content not shown: this partial clone has not downloaded it)");

    await git(target, [...options, "read-tree", tree], env);
    if (withheld.size) await git(target, [...options, "update-index", "--force-remove", "-z", "--stdin"], env, [...withheld.keys()].map((path) => `${path}\0`).join(""));
    // Two names that differ only in case are one file on some disks: --force lets the last one win.
    await git(target, [...options, "checkout-index", "--all", "--force"], env);

    const top = Buffer.from(target);
    if (ids.size) {
      const files = await filesOf(top);
      for (let i = 0; i < files.length; i += MAX_PARALLEL_FILES) await Promise.all(files.slice(i, i + MAX_PARALLEL_FILES).map((file) => withhold(file, content)));
    }
    for (const [raw, note] of withheld) {
      const name = Buffer.from(raw, "latin1");
      // Windows names are text, so one that is not UTF-8 is written with replacement characters.
      const path = inside(top, process.platform === "win32" ? Buffer.from(name.toString("utf8")) : name);
      await mkdir(path.subarray(0, path.lastIndexOf("/")), { recursive: true });
      await writeFile(path, `${note}\n`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
