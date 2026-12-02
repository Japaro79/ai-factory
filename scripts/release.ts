/**
 * `npm run release:prepare`: works out the next version from the Conventional Commits since the last `v*` tag
 * (all history when there is none), writes it to package.json and package-lock.json, and writes
 * release-notes/v<version>.md. A maintainer runs it on a clean checkout of main and opens a `chore(release)` PR;
 * `.github/workflows/release.yml` tags and publishes once that PR is merged. It never tags, commits or pushes.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export interface Commit {
  sha: string;
  subject: string;
  body: string;
  /** A merge commit carries no change of its own: the commits it brought are counted instead. */
  merge: boolean;
  /** The pull request that brought this commit in, when known from a merge commit. */
  pr?: number;
  /** For a merge commit, the shas of the commits it brought in. */
  brought?: string[];
}

export interface Entry {
  sha: string;
  /** The subject as written, without a trailing (#N). */
  raw: string;
  /** Undefined when the subject is not a Conventional Commit. */
  type?: string;
  scope?: string;
  description: string;
  breaking: boolean;
  breakingNote?: string;
  pr?: number;
  issues: number[];
}

export type Level = "major" | "minor" | "patch";

export class ReleaseError extends Error {}

const HEADER = /^(\w+)(?:\(([^)]+)\))?(!)?: (.+)$/;
const PR_SUFFIX = /\s*\(#(\d+)\)\s*$/;
const REVERT = /^(Revert|Reapply) "(.+)"$/;
const ISSUE_REF = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\s+#(\d+)/gi;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:[ \t]*(.*)$/m;
const REVERTED_SHA = /This reverts commit ([0-9a-f]{7,40})/;

/** A BREAKING CHANGE counts only inside a trailer paragraph (one that starts with a `Token: value` line), wherever it sits in the body. */
function breakingFooter(body: string): RegExpExecArray | null {
  for (const paragraph of body.replaceAll("\r\n", "\n").trim().split(/\n[ \t]*\n/)) {
    const found = /^(?:BREAKING CHANGE|[\w-]+)(?:: | #)/.test(paragraph) ? BREAKING_FOOTER.exec(paragraph) : null;
    if (found) return found;
  }
  return null;
}

export function parseCommit(commit: Commit): Entry {
  const prMatch = PR_SUFFIX.exec(commit.subject);
  const raw = commit.subject.replace(PR_SUFFIX, "");
  const pr = prMatch ? Number(prMatch[1]) : commit.pr;
  const issues = [...commit.body.matchAll(ISSUE_REF)].map((m) => Number(m[1])).filter((n) => n !== pr);
  const footer = breakingFooter(commit.body);
  const base = { sha: commit.sha, raw, pr, issues: [...new Set(issues)] };
  if (REVERT.test(raw)) return { ...base, type: "revert", description: raw, breaking: false };
  const header = HEADER.exec(raw);
  if (!header) return { ...base, description: raw, breaking: footer !== null };
  const [, type = "", scope, bang, description = ""] = header;
  return { ...base, type: type.toLowerCase(), scope, description, breaking: bang === "!" || footer !== null, breakingNote: footer?.[1]?.trim() || undefined };
}

const stripPr = (subject: string) => subject.replace(PR_SUFFIX, "");

/**
 * The entries of a release: merge commits skipped, release commits left out. A revert is paired with the commit it
 * undoes by the sha in its body (by subject when it has none); a `Reapply "<subject>"` (what git 2.43+ writes when a
 * revert is reverted) is paired the same way with the revert it undoes; a commit is in effect unless an effective revert undoes
 * it (so an even chain of reverts restores it) or a merge that brought it was reverted away.
 */
export function releaseEntries(commits: readonly Commit[]): Entry[] {
  // `commits` is newest first, as git log prints it, so a revert's target comes after it.
  const revertsOf = new Map<Commit, Commit[]>();
  const paired = new Set<Commit>();
  for (const [i, c] of commits.entries()) {
    const match = REVERT.exec(stripPr(c.subject));
    if (!match) continue;
    const [, kind, inner = ""] = match;
    const sha = REVERTED_SHA.exec(c.body)?.[1];
    const older = commits.slice(i + 1);
    const target = sha ? older.find((o) => o.sha.startsWith(sha) || sha.startsWith(o.sha)) : older.find((o) => stripPr(o.subject) === (kind === "Reapply" ? `Revert "${inner}"` : stripPr(inner)));
    if (!target) continue;
    revertsOf.set(target, [...(revertsOf.get(target) ?? []), c]);
    paired.add(c);
  }
  const memo = new Map<Commit, boolean>();
  const effective = (c: Commit): boolean => {
    const known = memo.get(c);
    if (known !== undefined) return known;
    const value = !(revertsOf.get(c) ?? []).some(effective) && !commits.some((m) => m.brought?.includes(c.sha) && !effective(m));
    memo.set(c, value);
    return value;
  };
  return commits
    .filter((c) => !c.merge && !paired.has(c) && effective(c))
    .map(parseCommit)
    .filter((e) => !(e.type === "chore" && e.scope === "release"));
}

/** The bump the entries call for, or undefined when nothing is releasable. A breaking change is always major. */
export function bumpLevel(entries: readonly Entry[]): Level | undefined {
  if (entries.some((e) => e.breaking)) return "major";
  if (entries.some((e) => e.type === "feat")) return "minor";
  if (entries.some((e) => e.type === "fix" || e.type === "revert")) return "patch";
  return undefined;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function parts(version: string): [number, number, number] {
  const m = SEMVER.exec(version);
  if (!m) throw new ReleaseError(`"${version}" is not a plain MAJOR.MINOR.PATCH version`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function bumpVersion(current: string, level: Level): string {
  const [major, minor, patch] = parts(current);
  if (level === "major") return `${major + 1}.0.0`;
  return level === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

export function nextVersion(current: string, entries: readonly Entry[]): { version: string; level: Level } | undefined {
  const level = bumpLevel(entries);
  return level ? { version: bumpVersion(current, level), level } : undefined;
}

function isGreater(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (const i of [0, 1, 2] as const) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

export function renderNotes(version: string, date: string, entries: readonly Entry[], repoUrl?: string): string {
  const refs = (e: Entry) => {
    const numbers = [...(e.pr ? [e.pr] : []), ...e.issues];
    if (!numbers.length) return "";
    const link = (n: number) => (repoUrl ? `[#${n}](${repoUrl}/${n === e.pr ? "pull" : "issues"}/${n})` : `#${n}`);
    return ` (${numbers.map(link).join(", ")})`;
  };
  const line = (e: Entry, text: string) => `- ${e.scope ? `**${e.scope}:** ` : ""}${text}${refs(e)}`;
  const rest = entries.filter((e) => !e.breaking);
  const blocks: string[] = [];
  const add = (title: string, items: Entry[], text: (e: Entry) => string) => {
    if (items.length) blocks.push(`## ${title}\n\n${items.map((e) => line(e, text(e))).join("\n")}`);
  };
  add("Breaking changes", entries.filter((e) => e.breaking), (e) => e.breakingNote || e.description);
  add("Features", rest.filter((e) => e.type === "feat"), (e) => e.description);
  add("Fixes", rest.filter((e) => e.type === "fix"), (e) => e.description);
  add("Other", rest.filter((e) => e.type !== "feat" && e.type !== "fix"), (e) => (e.type && e.type !== "revert" ? `${e.type}: ${e.description}` : e.description));
  return `# v${version}\n\nReleased ${date}.\n\n${blocks.join("\n\n")}\n`;
}

const git = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The highest `v<MAJOR>.<MINOR>.<PATCH>` tag reachable from HEAD, or undefined. */
export function lastTag(cwd: string): string | undefined {
  const tags = git(cwd, ["tag", "--merged", "HEAD", "--list", "v[0-9]*.[0-9]*.[0-9]*"]).split("\n").map((t) => t.trim()).filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  return tags.sort((a, b) => (isGreater(b.slice(1), a.slice(1)) ? 1 : -1))[0];
}

export function readCommits(cwd: string, since?: string): Commit[] {
  const range = since ? [`${since}..HEAD`] : ["HEAD"];
  const prOf = new Map<string, number>();
  const broughtBy = new Map<string, string[]>();
  for (const m of git(cwd, ["log", "--merges", "--format=%H%x1f%s", ...range]).split("\n").filter(Boolean)) {
    const [sha = "", subject = ""] = m.split("\x1f");
    const brought = git(cwd, ["rev-list", `${sha}^1..${sha}^2`]).split("\n").filter(Boolean);
    broughtBy.set(sha, brought);
    const pr = /^Merge pull request #(\d+)\b/.exec(subject)?.[1];
    if (pr) for (const b of brought) prOf.set(b, Number(pr));
  }
  const log = git(cwd, ["log", "--format=%H%x1f%P%x1f%s%x1f%b%x1e", ...range]);
  return log.split("\x1e").map((r) => r.replace(/^\n/, "")).filter(Boolean).map((record) => {
    const [sha = "", parents = "", subject = "", body = ""] = record.split("\x1f");
    return { sha, subject, body, merge: parents.split(" ").filter(Boolean).length > 1, pr: prOf.get(sha), brought: broughtBy.get(sha) };
  });
}

/** https://github.com/<owner>/<repo> from the origin remote, or undefined when it is not a GitHub URL. */
export function repoUrlOf(cwd: string): string | undefined {
  try {
    const url = git(cwd, ["remote", "get-url", "origin"]).trim();
    const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
    return m ? `https://github.com/${m[1]}` : undefined;
  } catch {
    return undefined;
  }
}

export interface PrepareOptions {
  cwd: string;
  dryRun: boolean;
  /** Overrides the computed version (for example to cut 1.0.0); it must be greater than the current one. */
  version?: string;
  now?: Date;
}

export interface Prepared {
  version: string;
  level: Level | "override";
  since?: string;
  notes: string;
  written: string[];
}

function readJson(file: string, text: string): { version?: string; packages?: Record<string, { version?: string }> } {
  if (text.charCodeAt(0) === 0xfeff) throw new ReleaseError(`${file} starts with a byte order mark; remove it first.`);
  try {
    return JSON.parse(text);
  } catch {
    throw new ReleaseError(`${file} is not valid JSON.`);
  }
}

/** Sets the root version, keeping the file as npm writes it (and its line endings); refuses a file it would reformat. */
function withVersion(file: string, text: string, version: string, lock: boolean): string {
  const crlf = text.includes("\r\n");
  const lf = text.replaceAll("\r\n", "\n");
  const data = readJson(file, lf);
  if (JSON.stringify(data, null, 2) + "\n" !== lf) throw new ReleaseError(`${file} is not formatted as npm writes it; refusing to rewrite it.`);
  data.version = version;
  const root = data.packages?.[""];
  if (lock && root) root.version = version;
  const next = JSON.stringify(data, null, 2) + "\n";
  return crlf ? next.replaceAll("\n", "\r\n") : next;
}

export function prepareRelease(options: PrepareOptions): Prepared {
  const { cwd, dryRun } = options;
  if (!dryRun && git(cwd, ["status", "--porcelain"]).trim()) throw new ReleaseError("The working tree is not clean: commit or stash your changes first.");
  const pkgFile = join(cwd, "package.json");
  const pkgText = readFileSync(pkgFile, "utf8");
  const current = readJson("package.json", pkgText).version ?? "";
  parts(current);
  const since = lastTag(cwd);
  if (since && since.slice(1) !== current) {
    throw new ReleaseError(`package.json is at ${current} but the last tag is ${since}: bring main up to date (git pull) or fix the version first.`);
  }
  const entries = releaseEntries(readCommits(cwd, since));
  let version: string;
  let level: Level | "override";
  if (options.version) {
    if (!isGreater(options.version, current)) throw new ReleaseError(`--version ${options.version} must be greater than ${current}.`);
    version = options.version;
    level = "override";
  } else {
    const next = nextVersion(current, entries);
    if (!next) throw new ReleaseError(`Nothing to release since ${since ?? "the first commit"}: no feat, fix, revert or breaking change.`);
    ({ version, level } = next);
  }
  const notesFile = join(cwd, "release-notes", `v${version}.md`);
  if (existsSync(notesFile)) throw new ReleaseError(`release-notes/v${version}.md already exists.`);
  const notes = renderNotes(version, (options.now ?? new Date()).toISOString().slice(0, 10), entries, repoUrlOf(cwd));
  const written: string[] = [];
  if (!dryRun) {
    const lockFile = join(cwd, "package-lock.json");
    // Compute everything before the first write so a refusal leaves nothing half written.
    const pkgNext = withVersion("package.json", pkgText, version, false);
    const lockNext = existsSync(lockFile) ? withVersion("package-lock.json", readFileSync(lockFile, "utf8"), version, true) : undefined;
    writeFileSync(pkgFile, pkgNext);
    written.push("package.json");
    if (lockNext !== undefined) {
      writeFileSync(lockFile, lockNext);
      written.push("package-lock.json");
    }
    mkdirSync(dirname(notesFile), { recursive: true });
    writeFileSync(notesFile, notes);
    written.push(`release-notes/v${version}.md`);
  }
  return { version, level, since, notes, written };
}

function main(): number {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false }, version: { type: "string" } } });
  try {
    const result = prepareRelease({ cwd: process.cwd(), dryRun: values["dry-run"] === true, version: values.version });
    const how = result.level === "override" ? "set by --version" : `${result.level} bump`;
    console.log(`Next version: ${result.version} (${how}, since ${result.since ?? "the first commit"})\n`);
    console.log(result.notes);
    if (values["dry-run"]) console.log("Dry run: nothing was written.");
    else console.log(`Wrote ${result.written.join(", ")}.\nNext: open a PR titled "chore(release): v${result.version}" with these files.`);
    return 0;
  } catch (error) {
    if (error instanceof ReleaseError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
