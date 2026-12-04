import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, posix, win32 } from "node:path";
import { pathEntryFolders, resolveOnPath } from "../adapters/commandRunner.ts";
import type { Backups } from "./backups.ts";
import { factoryCommand, isPackagedHome } from "./install.ts";

/**
 * The `factory` command: a small launcher in a folder on PATH that runs this checkout, so factory works from any
 * repository. Windows gets factory.cmd (cmd, PowerShell), a UTF-8 factory-launcher.mjs it starts (cmd.exe reads batch
 * files in the OEM code page, which would garble a non-ASCII checkout path) and an sh `factory` for Git Bash; elsewhere
 * only the sh `factory`. Every file carries an ownership marker with a hash of the rest of the file, so ours (even from
 * another checkout), edited by hand (modified) and foreign files can be told apart without knowing the checkout.
 * The step is opt-in: callers pass the environment and platform, and without them nothing here runs.
 */

export interface LauncherEnv {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

const MARK = "@@MARK@@";
const MARKER = /^(#|rem|\/\/) ai-factory launcher ([0-9a-f]{16})(?=\r?$)/m;
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const slash = (p: string) => p.replace(/\\/g, "/");
const shQuote = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;

type Ownership = "absent" | "ours" | "modified" | "foreign";

function ownership(text: string | undefined): Ownership {
  if (text === undefined) return "absent";
  const marker = MARKER.exec(text);
  if (!marker) return "foreign";
  return digest(text.replace(marker[0], "")) === marker[2] ? "ours" : "modified";
}

/** Replaces the marker line of a template with the marker that seals the rest of the file. */
const seal = (template: string, prefix: string) => template.replace(MARK, () => `${prefix} ai-factory launcher ${digest(template.replace(MARK, ""))}`);

export interface LauncherFile {
  name: string;
  content: string;
}

/** The files of the launcher for a checkout. */
export function launcherFiles(factoryHome: string, platform: NodeJS.Platform): LauncherFile[] {
  const [, ...cli] = factoryCommand(factoryHome);
  const sh = seal(
    [
      "#!/bin/sh",
      MARK,
      // node comes from an absolute PATH folder only, never from the working folder (an empty PATH entry means it).
      "set -f",
      "n=",
      "IFS=:",
      "for d in $PATH; do",
      '  case $d in /*) for x in node node.exe; do if [ -f "$d/$x" ] && [ -x "$d/$x" ]; then n="$d/$x"; break 2; fi; done;; esac',
      "done",
      "unset IFS",
      'if [ -z "$n" ]; then echo "factory: node was not found in an absolute PATH folder" >&2; exit 127; fi',
      `exec "$n" ${cli.map(shQuote).join(" ")} "$@"`,
      "",
    ].join("\n"),
    "#",
  );
  const files: LauncherFile[] = [{ name: "factory", content: sh }];
  if (platform !== "win32") return files;
  const mjs = seal(
    [
      MARK,
      'import { spawnSync } from "node:child_process";',
      `const result = spawnSync(process.execPath, [${cli.map((a) => JSON.stringify(a)).join(", ")}, ...process.argv.slice(2)], { stdio: "inherit" });`,
      'if (result.error) console.error(`factory: ${result.error.message}`);',
      "process.exit(result.status ?? 1);",
      "",
    ].join("\n"),
    "//",
  );
  // The batch file stays ASCII: the checkout path lives in the .mjs. node.exe comes from PATH (%%~$PATH:I), so a node
  // planted in the working folder never runs; DisableDelayedExpansion keeps `!` in arguments. The last line is read
  // whole, and its goto to a missing label ends the batch before node starts: cmd.exe never reads the file again, so
  // `setup uninstall` can delete it and node's exit code still comes through (npm's shims do the same).
  const cmd = seal(
    [
      "@echo off",
      MARK,
      "setlocal DisableDelayedExpansion",
      'set "FACTORY_NODE="',
      'for %%I in (node.exe) do set "FACTORY_NODE=%%~$PATH:I"',
      "if not defined FACTORY_NODE (",
      "  >&2 echo factory: node.exe was not found on PATH",
      "  exit /b 127",
      ")",
      'endlocal & goto #_factory_# 2>NUL || cd . & "%FACTORY_NODE%" "%~dp0factory-launcher.mjs" %*',
      "",
    ].join("\r\n"),
    "rem",
  );
  return [{ name: "factory.cmd", content: cmd }, { name: "factory-launcher.mjs", content: mjs }, ...files];
}

const apiOf = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);

/**
 * What sits at a path, judged on the entry itself: only a missing entry (ENOENT) is absent; a symlink, a directory,
 * another kind of entry or a file that cannot be read is foreign, so it is never followed, overwritten or removed.
 */
async function inspect(path: string): Promise<{ state: Ownership; text?: string }> {
  try {
    if (!(await lstat(path)).isFile()) return { state: "foreign" };
    const text = await readFile(path, "utf8");
    return { state: ownership(text), text };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "foreign" };
  }
}

/** Where the launcher may live, in preference order. */
function candidates(home: string, platform: NodeJS.Platform): string[] {
  const api = apiOf(platform);
  return [api.join(home, ".local", "bin"), ...(platform === "win32" ? [api.join(home, "AppData", "Roaming", "npm")] : []), api.join(home, "bin")];
}

const canonical = (folder: string, platform: NodeJS.Platform) => {
  const normalized = apiOf(platform).normalize(folder).replace(/[\\/]+$/, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
};

/** The folders of PATH, canonical, from the same `pathEntryFolders` rule resolveOnPath uses (quotes, relative entries). */
function pathFolders({ env, platform }: LauncherEnv): Set<string> {
  const raw = (platform === "win32" ? (env.PATH ?? env.Path) : env.PATH) ?? "";
  return new Set(pathEntryFolders(raw, platform).map((f) => canonical(f, platform)));
}

/** The folder to write: one that already holds a launcher of ours and is on PATH, else the first candidate on PATH, else the default. */
async function chooseFolder(home: string, factoryHome: string, launcher: LauncherEnv): Promise<{ folder: string; onPath: boolean }> {
  const folders = candidates(home, launcher.platform);
  const onPath = pathFolders(launcher);
  const listed = folders.filter((f) => onPath.has(canonical(f, launcher.platform)));
  for (const folder of listed) {
    for (const file of launcherFiles(factoryHome, launcher.platform)) {
      const { state } = await inspect(apiOf(launcher.platform).join(folder, file.name));
      if (state === "ours" || state === "modified") return { folder, onPath: true };
    }
  }
  return listed[0] ? { folder: listed[0], onPath: true } : { folder: folders[0]!, onPath: false };
}

/** Whether any candidate folder holds a file of ours (modified or not). */
export async function launcherInstalled(home: string, factoryHome: string, launcher: LauncherEnv): Promise<boolean> {
  const api = apiOf(launcher.platform);
  for (const folder of candidates(home, launcher.platform)) {
    for (const file of launcherFiles(factoryHome, launcher.platform)) {
      const { state } = await inspect(api.join(folder, file.name));
      if (state === "ours" || state === "modified") return true;
    }
  }
  return false;
}

export interface LauncherStep {
  action: "install" | "sync" | "uninstall";
  home: string;
  factoryHome: string;
  dryRun: boolean;
  backups: Backups;
  launcher: LauncherEnv;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Installs, refreshes or removes the launcher. Returns true when a write failed; a foreign or modified file never fails. */
export async function launcherStep(step: LauncherStep): Promise<boolean> {
  const { launcher, out } = step;
  const api = apiOf(launcher.platform);
  const files = launcherFiles(step.factoryHome, launcher.platform);
  const remove = step.action === "uninstall";
  const writes: (LauncherFile & { create: boolean })[] = [];
  const removals: string[] = [];
  const lines: string[] = [];
  let folders: string[];
  let notOnPath: string | undefined;
  if (remove) folders = candidates(step.home, launcher.platform);
  else {
    const chosen = await chooseFolder(step.home, step.factoryHome, launcher);
    folders = [chosen.folder];
    if (!chosen.onPath) notOnPath = chosen.folder;
  }
  for (const folder of folders) {
    for (const file of files) {
      const path = api.join(folder, file.name);
      const { state, text } = await inspect(path);
      if (state === "foreign") {
        if (!remove) lines.push(`launcher: ${path} is not ours, left as it is`);
      } else if (state === "modified") lines.push(`launcher: kept modified ${path}`);
      else if (remove) {
        if (state === "ours") removals.push(path);
      } else if (state === "absent" || text !== file.content) writes.push({ name: path, content: file.content, create: state === "absent" });
    }
  }
  const paths = remove ? removals : writes.map((w) => w.name);
  try {
    if (paths.length && step.dryRun) paths.forEach((p) => out(`launcher: would ${remove ? "delete" : "write"} ${p}`));
    else if (paths.length) {
      const backupId = await step.backups.snapshot(paths, `launcher ${step.action}`);
      for (const w of writes) {
        await mkdir(api.dirname(w.name), { recursive: true });
        // A new file is created exclusively, so a symlink that appeared meanwhile is never followed.
        await writeFile(w.name, w.content, { mode: 0o755, flag: w.create ? "wx" : "w" });
        if (launcher.platform !== "win32") await chmod(w.name, 0o755);
      }
      for (const path of removals) await rm(path, { force: true });
      out(`launcher: ${paths.length} file(s) ${remove ? "removed" : "written"}, backup ${backupId} (undo: factory setup restore ${backupId})`);
    } else if (!remove && !lines.length) out(`launcher: up to date (${folders[0]})`);
  } catch (error) {
    step.err(`launcher: not ${remove ? "removed" : "written"}: ${error instanceof Error ? error.message : error}`);
    return true;
  }
  lines.forEach((line) => out(line));
  if (notOnPath) out(`launcher: ${notOnPath} is not on PATH; add it to PATH to run factory from any folder`);
  return false;
}

const samePath = async (a: string, b: string, platform: NodeJS.Platform) => {
  const api = apiOf(platform);
  const norm = (p: string) => (platform === "win32" ? api.normalize(p).toLowerCase() : api.normalize(p));
  if (norm(a) === norm(b)) return true;
  try {
    return norm(await realpath(a)) === norm(await realpath(b));
  } catch {
    return false;
  }
};

/**
 * Whether `found` is the package manager's own shim for the installed package at `factoryHome`: only for a packaged
 * home, and only when the shim provably runs the bin file named by that package's package.json. POSIX: a symlink that
 * resolves to the bin file. Windows: a shim (.cmd, .ps1 or sh) whose every reference to a file next to it, resolved
 * from the shim's folder, is that bin file. Anything else is not tied to this installation.
 */
async function isPackageManagerShim(found: string, factoryHome: string, launcher: LauncherEnv): Promise<boolean> {
  if (!isPackagedHome(factoryHome)) return false;
  try {
    const manifest = JSON.parse(await readFile(join(factoryHome, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
    const binPath = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.factory;
    if (typeof binPath !== "string" || !binPath) return false;
    const bin = join(factoryHome, binPath);
    if (launcher.platform !== "win32") return (await lstat(found)).isSymbolicLink() && (await samePath(found, bin, launcher.platform));
    const text = await readFile(found, "utf8");
    // npm's .cmd writes "%dp0%\<path>", its .ps1 and sh shims "$basedir/<path>"; node.exe next to the shim is its own runtime.
    const refs = [...text.matchAll(/(?:%dp0%|\$basedir)[\\/]+([^"\r\n%]+)"/gi)].map((m) => m[1]!).filter((r) => r.toLowerCase() !== "node.exe");
    if (!refs.length) return false;
    for (const ref of refs) if (!(await samePath(win32.resolve(win32.dirname(found), ref), bin, "win32"))) return false;
    return true;
  } catch {
    return false;
  }
}

/** The doctor's read-only verdict: ok when `factory` on PATH is our up-to-date launcher, else a warning with the remedy. */
export async function launcherCheck(home: string, factoryHome: string, launcher: LauncherEnv): Promise<{ status: "ok" | "warn"; detail: string }> {
  const api = apiOf(launcher.platform);
  const found = await resolveOnPath("factory", launcher.env, launcher.platform);
  const sync = "run factory setup sync";
  const blockedBy = (path: string) => ({ status: "warn" as const, detail: `${path} is not ours and setup leaves it alone; remove or move it, then ${sync}` });
  if (!found) {
    // resolveOnPath skips directories and broken symlinks, but sync leaves them where it would write the launcher.
    const { folder: target } = await chooseFolder(home, factoryHome, launcher);
    for (const file of launcherFiles(factoryHome, launcher.platform)) {
      const path = api.join(target, file.name);
      if ((await inspect(path)).state === "foreign") return blockedBy(path);
    }
    const [folder] = candidates(home, launcher.platform);
    return (await launcherInstalled(home, factoryHome, launcher))
      ? { status: "warn", detail: `installed, but its folder is not on PATH; add it to PATH (default ${folder})` }
      : { status: "warn", detail: `missing; ${sync}` };
  }
  if ((await inspect(found)).state === "foreign") {
    if (await isPackageManagerShim(found, factoryHome, launcher)) return { status: "ok", detail: `${found} is the package manager's shim for the installed package in ${factoryHome}` };
    return { status: "warn", detail: `${found} comes first on PATH and is not the factory launcher; remove it or put the launcher folder first` };
  }
  let modified = false;
  let stale = false;
  let foreign: string | undefined;
  for (const file of launcherFiles(factoryHome, launcher.platform)) {
    const path = api.join(api.dirname(found), file.name);
    const { state, text } = await inspect(path);
    if (state === "modified") modified = true;
    else if (state === "foreign") foreign ??= path;
    else if (text !== file.content) stale = true;
  }
  if (modified) return { status: "warn", detail: `${found} was modified by hand; remove it, then ${sync}` };
  if (foreign) return blockedBy(foreign);
  if (stale) return { status: "warn", detail: `${found} is out of date or points at another checkout; ${sync}` };
  return { status: "ok", detail: `${found} runs ${factoryHome}` };
}
