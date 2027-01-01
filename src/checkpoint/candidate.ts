import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inspectBlobs } from "./imageContent.ts";
import type { FileChange } from "./risk.ts";
import { SensitiveContent } from "./sensitiveContent.ts";

const run = promisify(execFile);

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

export class DiffTooLargeError extends Error {
  readonly limitBytes = MAX_GIT_OUTPUT;
  constructor() {
    super(`The change is too large to assess: git's output passes the ${MAX_GIT_OUTPUT / 1024 / 1024} MB limit. Assess a shorter range or smaller commits.`);
    this.name = "DiffTooLargeError";
  }
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, maxBuffer = MAX_GIT_OUTPUT): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd, env: env ? { ...process.env, ...env } : process.env, maxBuffer });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new DiffTooLargeError();
    throw error;
  }
}

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"];
const imagePathspecs = (magic: string) => IMAGE_EXTENSIONS.map((extension) => `:(${magic})**/*.${extension}`);

/** Above this, old and new content together but without a real image, a disguised file is reported instead of shown. */
const MAX_SHOWN_IMAGE_BYTES = 1024 * 1024;
/** The same for all the disguised files shown in one patch, which keeps it under git's output limit. */
const MAX_SHOWN_TOTAL_BYTES = 8 * 1024 * 1024;
/** Kept well under the Windows command-line limit. */
const MAX_PATHSPEC_CHARS = 16_000;
const TOO_LARGE_NOTE = "(content not shown: named like an image, is not one, and is over the size limit for showing such files)\n";
const NOT_UTF8_NOTE = "(content not checked: the file name is not valid UTF-8)\n";

/**
 * What every `git diff` for reviewers needs before `withholdSensitive` can read it: fixed, so that no setting of the user
 * (diff.noprefix, color.diff, diff.submodule, an external diff…) changes the headers the paths are read from.
 */
export const REVIEW_DIFF_OPTIONS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/"];

/** One section per file. Only "\n" ends a line: file content may hold "\r" or U+2028 followed by a forged header. */
const splitSections = (patch: string) => patch.split(/(?<=^|\n)(?=diff --git )/).filter(Boolean);
const headerOf = (section: string) => section.slice(0, section.indexOf("\n"));
const isStub = (section: string) => section.includes("\nBinary files ");

/** How git's output reads where a file name has bytes that are not UTF-8: no pathspec can select such a file alone. */
const INVALID_BYTES = "\uFFFD";

/** A pathspec for one file. The last letter is a class so that git never reads the path as a folder prefix. */
function exactPathspec(path: string): string {
  // Classes, not backslash escapes, which Windows reads as folder separators.
  const glob = path.replace(/[*?[\\]/g, (c) => (c === "\\" ? "[\\\\]" : `[${c}]`));
  return `:(top,glob)${glob.slice(0, -1)}[${glob.slice(-1)}]`;
}

function chunkPathspecs(pathspecs: string[]): string[][] {
  const chunks: string[][] = [];
  let length = MAX_PATHSPEC_CHARS;
  for (const spec of pathspecs) {
    // Three more characters per argument for the space and quotes of the command line.
    if (length + spec.length + 3 > MAX_PATHSPEC_CHARS) {
      chunks.push([]);
      length = 0;
    }
    chunks[chunks.length - 1]!.push(spec);
    length += spec.length + 3;
  }
  return chunks;
}

type Diff = (extra: string[], pathspecs: string[], from?: string, to?: string) => Promise<string>;

/**
 * The section of a file that has a real image on one side: its stub with the other side in place of git's "Binary files"
 * line. A type change (a symbolic link) has a section per side, and the image's own keeps its stub.
 */
function besideImage(stub: string, code: { side: "old" | "new"; text: string }): string {
  const half = stub.includes("\nnew file mode ") ? "new" : stub.includes("\ndeleted file mode ") ? "old" : undefined;
  if (half) return half === code.side ? code.text : stub;
  const content = code.text.indexOf("\n--- "); // none for an empty file
  const note = `(the ${code.side === "new" ? "old" : "new"} content is a real image, not shown)\n`;
  return stub.slice(0, stub.indexOf("\nBinary files ") + 1) + note + (content === -1 ? "" : code.text.slice(content + 1));
}

/**
 * Git hides a file named like an image as binary when it holds a NUL byte or .gitattributes says so, even if it is code.
 * Such a file is shown as text, except a side of it that is a real image; sensitive paths are never revealed.
 */
async function showDisguised(root: string, images: string, list: (format: string[]) => Promise<string>, diff: Diff): Promise<string> {
  const sections = splitSections(images);
  if (!sections.some(isStub)) return images;

  const [raw, numstat] = await Promise.all([list(["--raw", "-z", "--no-abbrev"]), list(["--numstat", "-z"])]);
  const binary = new Set(numstat.split("\0").filter((e) => e.startsWith("-\t-\t")).map((e) => e.slice(4)));
  const hidden: { path: string; ids: string[] }[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const path = parts[i + 1]!;
    // ":<old mode> <new mode> <old id> <new id> <status>", with an all-zero id for a side that does not exist.
    if (binary.has(path)) hidden.push({ path, ids: parts[i]!.split(" ").slice(2, 4).filter((id) => !/^0+$/.test(id)) });
  }
  const candidates = hidden.filter((f) => !isSensitivePath(f.path) && !f.path.includes(INVALID_BYTES));
  const blobs = await inspectBlobs(root, [...new Set(candidates.flatMap((f) => f.ids))]);
  const isImage = (id: string) => blobs.get(id)!.image;
  const disguised = candidates.filter((f) => !f.ids.every(isImage));
  // In git's order: a file that does not fit is left out, and a later, smaller one may still fit.
  const fitting: typeof disguised = [];
  const tooLarge: typeof disguised = [];
  let total = 0;
  for (const file of disguised) {
    const size = file.ids.reduce((sum, id) => sum + (isImage(id) ? 0 : blobs.get(id)!.size), 0);
    if (size > MAX_SHOWN_IMAGE_BYTES || total + size > MAX_SHOWN_TOTAL_BYTES) tooLarge.push(file);
    else {
      fitting.push(file);
      total += size;
    }
  }

  const sectionsFor = async (files: typeof hidden, extra: string[], from?: string, to?: string) => {
    const output: string[] = [];
    for (const chunk of chunkPathspecs(files.map((f) => exactPathspec(f.path)))) output.push(...splitSections(await diff(extra, chunk, from, to)));
    return output;
  };
  // Against the empty tree, the side that is not an image is shown whole and git never prints the image.
  const beside = new Map<string, { side: "old" | "new"; text: string }>();
  const newOnly = fitting.filter((f) => f.ids.some(isImage) && isImage(f.ids[0]!));
  const oldOnly = fitting.filter((f) => f.ids.some(isImage) && !isImage(f.ids[0]!));
  if (newOnly.length || oldOnly.length) {
    const empty = await emptyTree(root);
    for (const text of await sectionsFor(newOnly, ["--text"], empty)) beside.set(headerOf(text), { side: "new", text });
    for (const text of await sectionsFor(oldOnly, ["--text"], undefined, empty)) beside.set(headerOf(text), { side: "old", text });
  }
  const shown = new Map<string, string>();
  for (const section of await sectionsFor(fitting.filter((f) => !f.ids.some(isImage)), ["--text"])) {
    shown.set(headerOf(section), (shown.get(headerOf(section)) ?? "") + section);
  }
  // The plain diff of the large files only serves to find their headers.
  const large = new Set((await sectionsFor(tooLarge, [])).map(headerOf));

  // Sections are matched by their header line as git wrote it. A file whose type changed has two with the same header.
  const stubbed = new Set(sections.filter(isStub).map(headerOf));
  const replaced = new Set<string>();
  return sections
    .map((section) => {
      const header = headerOf(section);
      const text = stubbed.has(header) ? shown.get(header) : undefined;
      if (text !== undefined) {
        if (replaced.has(header)) return "";
        replaced.add(header);
        return text;
      }
      if (!isStub(section)) return section;
      const code = beside.get(header);
      if (code) return besideImage(section, code);
      // Read from the header, so it also covers two names that print the same.
      if (header.includes(INVALID_BYTES)) return section + NOT_UTF8_NOTE;
      return large.has(header) ? section + TOO_LARGE_NOTE : section;
    })
    .join("");
}

/**
 * The diff reviewers read. `--text` shows source files that .gitattributes marks as binary, but it would also dump image
 * bytes, so images are diffed without it, and the files that only look like images are shown afterwards. Fixed
 * pathspecs, not a list of the changed paths, which could pass the Windows command-line limit.
 */
async function patchBetween(root: string, from: string, to: string, ...options: string[]): Promise<string> {
  // An inherited GIT_LITERAL_PATHSPECS=1 would read the pathspecs as file names and return an empty patch without an error,
  // and GIT_ICASE_PATHSPECS=1 would let the pathspec of x.png also select X.PNG.
  const env = { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" };
  const diff: Diff = (extra, pathspecs, old = from, now = to) =>
    git(root, ["-c", "core.quotePath=false", "diff", ...REVIEW_DIFF_OPTIONS, ...options, ...extra, old, now, "--", ...pathspecs], env);
  const [others, images] = await Promise.all([diff(["--text"], imagePathspecs("top,exclude,icase,glob")), diff([], imagePathspecs("top,icase,glob"))]);
  const list = (format: string[]) =>
    git(root, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...format, from, to, "--", ...imagePathspecs("top,icase,glob")], env);
  return others + (await showDisguised(root, images, list, diff));
}

/** The exact change under review, frozen as two git trees; reviewers see these bytes and nothing else. */
export interface Candidate {
  root: string;
  baseTree: string;
  candidateTree: string;
  /** sha256 of the base and candidate trees: the same content always gets the same identity. */
  identity: string;
  changes: FileChange[];
  /** Unified diff from base to candidate, with the content of sensitive files withheld. */
  patch: string;
}

export interface FreezeOptions {
  /** Compare against this ref instead of HEAD. */
  baseRef?: string;
  /** Review only committed work (base..HEAD), ignoring uncommitted edits. */
  committedOnly?: boolean;
  /** Review only what is staged in the index (for the pre-commit gate), ignoring unstaged edits. */
  staged?: boolean;
}

/**
 * Copies the index keeping its mtime. Git trusts an entry's cached stat only when the file is older than the index, so
 * a copy with a fresh mtime would hide a same-size edit made in the index's own timestamp tick (a "racy" entry) and
 * freeze stale content. Some platforms keep the mtime on copy and others do not, so it is set explicitly; the Date
 * rounds it down to the millisecond, which only makes git re-check more entries, never fewer. No index: start empty.
 */
async function copyIndex(source: string, target: string): Promise<void> {
  const copied = await copyFile(source, target).then(
    () => true,
    () => false,
  );
  if (!copied) return;
  const { atime, mtime } = await stat(source);
  await utimes(target, atime, mtime);
}

/**
 * Freezes the working tree (tracked and untracked files, .gitignore respected) into a tree object through a throwaway
 * index, so the user's real index and files are never touched.
 */
async function workingTree(root: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-check-index-"));
  const index = join(dir, "index");
  try {
    const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
    await copyIndex(join(gitDir, "index"), index);
    const env = { GIT_INDEX_FILE: index };
    await git(root, ["add", "-A", "--", "."], env);
    return (await git(root, ["write-tree"], env)).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The root of the git repository that holds `cwd`; a clear error when there is none. */
export async function repoRoot(cwd: string): Promise<string> {
  try {
    return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    throw new Error(`gate: ${cwd} is not inside a git repository.`);
  }
}

async function hasCommits(root: string): Promise<boolean> {
  return git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
    () => true,
    () => false,
  );
}

/** The empty tree, in the repository's own hash format: the base of a repository's first commit. */
async function emptyTree(root: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-check-empty-"));
  try {
    return (await git(root, ["write-tree"], { GIT_INDEX_FILE: join(dir, "index") })).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface PatchSection {
  path?: string;
  text: string;
  added: string[];
}

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/** The path in a "--- " or "+++ " line, without its prefix. Git quotes, as in C, names with quotes, backslashes or control characters. */
function headerPath(line: string): string | undefined {
  // Git ends the line with a tab when the name has a space.
  let name = line.slice(4).replace(/\t$/, "");
  if (name.startsWith('"') && name.endsWith('"')) {
    // Octal escapes are bytes of UTF-8, so the name is decoded as bytes.
    const bytes = Buffer.from(name.slice(1, -1), "utf8").toString("latin1");
    const raw = bytes.replace(/\\([0-7]{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : (ESCAPES[e] ?? e)));
    name = Buffer.from(raw, "latin1").toString("utf8");
  }
  return /^[ab]\//.test(name) ? name.slice(2) : undefined; // "/dev/null" for a side that does not exist
}

/**
 * Splits a unified diff into one section per file. Header lines are read only before the first hunk, so an added line
 * whose content starts with "++" is never taken for a file header.
 */
export function splitPatch(patch: string): PatchSection[] {
  return splitSections(patch).map((text) => {
    let path: string | undefined;
    let inHunk = false;
    const added: string[] = [];
    for (const raw of text.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (!inHunk) {
        if (line.startsWith("@@")) inHunk = true;
        else if (line.startsWith("--- ") || line.startsWith("+++ ")) path = headerPath(line) ?? path;
        continue;
      }
      if (line.startsWith("@@")) continue;
      if (line.startsWith("+")) added.push(line.slice(1));
    }
    return { path, text, added };
  });
}

/** Files whose content never goes to a reviewer model: keys, certificates, env files, credentials. */
export function isSensitivePath(path: string): boolean {
  const lower = path.toLowerCase();
  const name = lower.split("/").pop() ?? "";
  return (
    name === ".env" ||
    name.startsWith(".env.") ||
    /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
    name === "credentials" ||
    lower.split("/").slice(0, -1).includes("secrets")
  );
}

const MAX_PARALLEL_LISTINGS = 8;

/** The empty blob, in git's two hash formats: an empty sensitive file is not the original of every empty file. */
const EMPTY_BLOBS = ["e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"];

export interface SensitiveFiles {
  /** The path of each sensitive file, by the git id of its content. */
  ids: Map<string, string>;
  content: SensitiveContent;
}

/** The content of several blobs, read with one git process. One that the repository lacks is left out. */
async function readBlobs(root: string, ids: string[]): Promise<Map<string, string>> {
  const blobs = new Map<string, string>();
  if (!ids.length) return blobs;
  const reading = run("git", ["cat-file", "--batch"], { cwd: root, maxBuffer: Infinity, encoding: "buffer" });
  reading.child.stdin!.on("error", () => {}); // git's own failure says why
  reading.child.stdin!.end(ids.map((id) => `${id}\n`).join(""));
  const { stdout } = await reading;
  let at = 0;
  for (const id of ids) {
    // "<id> blob <size>\n<content>\n", or "<id> missing\n"
    const end = stdout.indexOf(10, at);
    const header = stdout.toString("latin1", at, end);
    if (header === `${id} missing`) {
      at = end + 1;
      continue;
    }
    const size = / blob (\d+)$/.exec(header)?.[1];
    if (size === undefined) throw new Error(`git cat-file did not return the content of ${id}`);
    blobs.set(id, stdout.toString("utf8", end + 1, end + 1 + Number(size)));
    at = end + 1 + Number(size) + 1;
  }
  return blobs;
}

/** The sensitive files of several trees or commits, changed or not. */
export async function sensitiveFiles(root: string, trees: string[]): Promise<SensitiveFiles> {
  const ids = new Map<string, string>();
  const blobs: string[] = [];
  // Every file of the repository, changed or not, so this list has no size limit of its own.
  const list = (tree: string) => git(root, ["ls-tree", "-r", "-z", "--full-tree", tree], undefined, Infinity);
  const unique = [...new Set(trees)];
  // A few at a time: `trees` may hold every commit of a branch.
  for (let i = 0; i < unique.length; i += MAX_PARALLEL_LISTINGS) {
    for (const listing of await Promise.all(unique.slice(i, i + MAX_PARALLEL_LISTINGS).map(list))) {
      for (const entry of listing.split("\0")) {
        // "<mode> <type> <id>\t<path>"
        const tab = entry.indexOf("\t");
        const path = entry.slice(tab + 1);
        const [, type, id] = entry.slice(0, tab).split(" ");
        if (!id || !isSensitivePath(path) || EMPTY_BLOBS.includes(id) || ids.has(id)) continue;
        ids.set(id, path);
        if (type === "blob") blobs.push(id);
      }
    }
  }
  const contents = await readBlobs(root, blobs);
  return { ids, content: new SensitiveContent([...contents].map(([id, text]) => ({ path: ids.get(id)!, content: text }))) };
}

/** The files changed between two trees whose old or new content is exactly that of a sensitive file, with that file's path. */
async function sensitiveCopies(root: string, from: string, to: string, ids: Map<string, string>): Promise<Map<string, string>> {
  const copies = new Map<string, string>();
  if (!ids.size) return copies;
  const raw = (await git(root, ["diff", "--no-ext-diff", "--no-renames", "--raw", "-z", "--no-abbrev", from, to])).split("\0");
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const id = raw[i]!.split(" ").slice(2, 4).find((blob) => ids.has(blob));
    if (id) copies.set(raw[i + 1]!, ids.get(id)!);
  }
  return copies;
}

export const withheldNote = (reason: string, original?: string) =>
  `(content withheld from reviewers: ${reason}${original === undefined ? "" : `, ${JSON.stringify(original)}`})`;
export const SENSITIVE_FILE = "sensitive file";
export const EDITED_COPY = "most of what it shows is in a sensitive file";
export const withheldLine = (original: string) => `(line withheld from reviewers: it holds a secret of a sensitive file, ${JSON.stringify(original)})`;

/** The lines after a section's header, with a note in place of those that hold a secret. */
function withoutSecrets(lines: string[], content: SensitiveContent): string[] {
  return lines.map((line) => {
    // "@@ -1,2 +1,3 @@ <an earlier line of the file>". Git may cut that line, and a part of a secret is not recognized.
    const mark = /^@@ .*? @@/.exec(line)?.[0];
    if (mark !== undefined) return mark;
    const original = content.secretIn(line.slice(1));
    return original === undefined ? line : line.slice(0, 1) + withheldLine(original);
  });
}

/**
 * The diff reviewers read: sensitive files and their copies, exact or edited, keep their header but never their content,
 * nor does a file whose path cannot be read. In any other file, only the lines that hold a secret of a sensitive file are
 * withheld. Each note names the original, so that code cannot be hidden by a copy without a trace. With sensitive files in
 * the repository, hunk headers lose the line that git repeats in them.
 */
async function forReviewers(root: string, from: string, to: string, sections: PatchSection[], others: string[]): Promise<string> {
  const { ids, content } = await sensitiveFiles(root, [from, to, ...others]);
  const copies = await sensitiveCopies(root, from, to, ids);
  return sections
    .map(({ path, text }) => {
      const start = text.search(/\n(?=@@)/);
      if (start === -1) return text;
      const withheld = (note: string) => `${text.slice(0, start).trimEnd()}\n${note}\n`;
      if (path === undefined || isSensitivePath(path)) return withheld(withheldNote(SENSITIVE_FILE));
      const exact = copies.get(path);
      if (exact !== undefined) return withheld(withheldNote("its old or new content is that of a sensitive file", exact));
      if (!ids.size) return text;
      const lines = text.slice(start + 1).split("\n");
      const edited = content.copyOf(lines.filter((line) => /^[-+ ]/.test(line)).map((line) => line.slice(1)));
      if (edited !== undefined) return withheld(withheldNote(EDITED_COPY, edited));
      return `${text.slice(0, start + 1)}${withoutSecrets(lines, content).join("\n")}`;
    })
    .join("");
}

/**
 * A diff from `from` to `to` made with `REVIEW_DIFF_OPTIONS`, as reviewers may read it. Copies of the sensitive files of
 * `others` are withheld too.
 */
export async function withholdSensitive(root: string, from: string, to: string, patch: string, others: string[] = []): Promise<string> {
  return forReviewers(root, from, to, splitPatch(patch), others);
}

/** One entry of `git diff --numstat -z`; the path is the rest of it, which may hold tabs. */
function numstatEntry(entry: string): { added: string; deleted: string; path: string } {
  const [added = "", deleted = "", ...path] = entry.split("\t");
  return { added, deleted, path: path.join("\t") };
}

/**
 * Changed lines (additions plus deletions) and the reviewers' diff between two frozen trees: the size of a correction.
 * Copies of the sensitive files of `others` are withheld too.
 */
export async function diffTrees(root: string, from: string, to: string, others: string[] = []): Promise<{ lines: number; patch: string; paths: string[] }> {
  const [numstat, patch] = await Promise.all([
    git(root, ["-c", "core.quotePath=false", "diff", "--numstat", "--no-renames", "-z", from, to]),
    patchBetween(root, from, to),
  ]);
  let lines = 0;
  const paths: string[] = [];
  for (const entry of numstat.split("\0").filter(Boolean)) {
    const { added, deleted, path } = numstatEntry(entry);
    if (path) paths.push(path);
    if (added !== "-") lines += Number(added) + Number(deleted);
  }
  return { lines, patch: await withholdSensitive(root, from, to, patch, others), paths };
}

/** `others`: more trees whose sensitive files must not reach the reviewers through a copy. */
export async function freezeCandidate(cwd: string, options: FreezeOptions = {}, others: string[] = []): Promise<Candidate> {
  if (options.committedOnly && !options.baseRef) throw new Error("--committed-only needs --base-ref <ref>: the commits after that ref are the change.");
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const baseTree = options.baseRef || (await hasCommits(root)) ? (await git(root, ["rev-parse", `${options.baseRef ?? "HEAD"}^{tree}`])).trim() : await emptyTree(root);
  // write-tree only stores tree objects; it never changes the index or the files.
  const candidateTree = options.committedOnly
    ? (await git(root, ["rev-parse", "HEAD^{tree}"])).trim()
    : options.staged
      ? (await git(root, ["write-tree"])).trim()
      : await workingTree(root);

  const diff = (...args: string[]) =>
    git(root, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ...args, baseTree, candidateTree]);
  const [numstat, raw, patch] = await Promise.all([
    diff("--numstat", "-z"),
    diff("--raw", "-z"),
    patchBetween(root, baseTree, candidateTree, "--unified=3"),
  ]);

  const modes = new Map<string, { oldMode: string; newMode: string }>();
  const rawParts = raw.split("\0");
  for (let i = 0; i + 1 < rawParts.length; i += 2) {
    const meta = rawParts[i]!.trim();
    if (!meta.startsWith(":")) continue;
    const [oldMode, newMode] = meta.slice(1).split(" ");
    modes.set(rawParts[i + 1]!, { oldMode: oldMode!, newMode: newMode! });
  }

  const sections = splitPatch(patch);
  const added = new Map(sections.filter((s) => s.path !== undefined).map((s) => [s.path!, s.added]));
  const changes: FileChange[] = [];
  for (const entry of numstat.split("\0").filter(Boolean)) {
    const { added: a, deleted: d, path } = numstatEntry(entry);
    if (!path) continue;
    const binary = a === "-" && d === "-";
    const mode = modes.get(path);
    const additions = binary ? 0 : Number(a);
    const deletions = binary ? 0 : Number(d);
    const change: FileChange = { path, additions, deletions, addedLines: added.get(path) ?? [] };
    if (binary) change.binary = true;
    // A new executable file (000000 -> 100755) counts as a mode change; a plain new or deleted file does not.
    const newExecutable = mode?.oldMode === "000000" && mode.newMode === "100755";
    if (mode && (newExecutable || (mode.oldMode !== "000000" && mode.newMode !== "000000" && mode.oldMode !== mode.newMode))) {
      change.oldMode = mode.oldMode;
      change.newMode = mode.newMode;
      if (additions + deletions === 0) change.modeOnly = true;
    }
    changes.push(change);
  }

  const identity = createHash("sha256").update(`${baseTree}:${candidateTree}`).digest("hex");
  return { root, baseTree, candidateTree, identity, changes, patch: await forReviewers(root, baseTree, candidateTree, sections, others) };
}
