import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Backups } from "../../src/harness/backups.ts";
import { runDoctor } from "../../src/harness/doctor.ts";
import { launcherCheck, launcherStep, type LauncherEnv } from "../../src/harness/launcher.ts";
import { setupAgents } from "../../src/harness/setup.ts";

const windows = process.platform === "win32";
const nodeDir = dirname(process.execPath);

let root: string;
let home: string;
let checkout: string;
let out: string[];
let err: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-launcher-"));
  home = join(root, "home é");
  // A checkout whose path has a space, a % and an accent; its tsx echoes what it was started with and exits 7.
  checkout = join(root, "fáctory % checkout");
  await mkdir(join(checkout, "node_modules", "tsx", "dist"), { recursive: true });
  await writeFile(join(checkout, "node_modules", "tsx", "dist", "cli.mjs"), "console.log(JSON.stringify({ args: process.argv.slice(5), cwd: process.cwd() }));\nprocess.exit(7);\n");
  await mkdir(home, { recursive: true });
  out = [];
  err = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bin = (...parts: string[]) => join(home, ...parts);
const launcherEnv = (...folders: string[]): LauncherEnv => ({ env: { PATH: [...folders, nodeDir].join(delimiter) }, platform: process.platform });
const names = windows ? ["factory", "factory.cmd", "factory-launcher.mjs"] : ["factory"];
const exists = (p: string) => stat(p).then(() => true, () => false);

const planOptions = (factoryHome = checkout) => ({ factoryHome, personalFile: join(root, "no-personal.md"), settingsFile: join(root, "no-harness.json") });
const run = (action: "install" | "sync" | "uninstall", launcher: LauncherEnv | undefined, agentList = "codex", dryRun = false, factoryHome = checkout) =>
  setupAgents({
    action,
    agentList,
    dryRun,
    home,
    backups: new Backups(join(root, "backups")),
    planOptions: planOptions(factoryHome),
    launcher,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
const doctor = (launcher?: LauncherEnv) => {
  const lines: string[] = [];
  return runDoctor({ home, factoryHome: checkout, notesFile: join(root, "notes.db"), nodeVersion: process.version, agentList: "codex", planOptions: planOptions(), hasCommand: async () => true, launcher, json: true, out: (l) => lines.push(l), err: () => {} }).then(() => {
    const checks = JSON.parse(lines.join("\n")).checks as { name: string; status: string; detail: string }[];
    return checks.find((c) => c.name === "launcher");
  });
};
const folderFiles = (folder: string) => readdir(folder).catch(() => [] as string[]);

describe("setup installs the launcher (S1, S2, S3, S4)", () => {
  it("install writes the launcher files in ~/.local/bin when it is on PATH", async () => {
    expect(await run("install", launcherEnv(bin(".local", "bin")))).toBe(0);
    expect((await folderFiles(bin(".local", "bin"))).sort()).toEqual([...names].sort());
    expect(out.some((l) => /^launcher: \d file\(s\) written, backup .+ \(undo: factory setup restore /.test(l))).toBe(true);
    expect(out.some((l) => l.includes("is not on PATH"))).toBe(false);
    expect(err).toEqual([]);
    const sh = await readFile(bin(".local", "bin", "factory"), "utf8");
    expect(sh).toMatch(/^#!\/bin\/sh\n# ai-factory launcher [0-9a-f]{16}\n/);
    if (!windows) expect((await stat(bin(".local", "bin", "factory"))).mode & 0o777).toBe(0o755);
  });

  it("works for every preset, install and sync", async () => {
    for (const preset of ["full", "minimal", "rules"]) {
      await rm(bin(".local"), { recursive: true, force: true });
      const code = await setupAgents({ action: "install", dryRun: false, home, backups: new Backups(join(root, "backups")), preset, planOptions: planOptions(), launcher: launcherEnv(bin(".local", "bin")), out: () => {}, err: () => {} });
      expect(code).toBe(0);
      expect((await folderFiles(bin(".local", "bin"))).sort()).toEqual([...names].sort());
    }
    await rm(bin(".local"), { recursive: true, force: true });
    expect(await run("sync", launcherEnv(bin(".local", "bin")))).toBe(0);
    expect((await folderFiles(bin(".local", "bin"))).sort()).toEqual([...names].sort());
  });

  it("picks the first candidate folder on PATH", async () => {
    expect(await run("install", launcherEnv(bin("bin")))).toBe(0);
    expect(await folderFiles(bin("bin"))).toContain("factory");
    expect(await exists(bin(".local"))).toBe(false);
  });

  it.skipIf(!windows)("on Windows tries AppData/Roaming/npm before ~/bin", async () => {
    expect(await run("install", launcherEnv(bin("bin"), bin("AppData", "Roaming", "npm")))).toBe(0);
    expect(await folderFiles(bin("AppData", "Roaming", "npm"))).toContain("factory.cmd");
    expect(await exists(bin("bin"))).toBe(false);
  });

  it("with no candidate on PATH writes ~/.local/bin and tells the user to add it, never touching PATH", async () => {
    const launcher = launcherEnv();
    expect(await run("install", launcher)).toBe(0);
    expect(await folderFiles(bin(".local", "bin"))).toContain("factory");
    expect(out).toContain(`launcher: ${bin(".local", "bin")} is not on PATH; add it to PATH to run factory from any folder`);
    expect(launcher.env.PATH).toBe(nodeDir);
  });

  it("is idempotent: a second run changes nothing", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    const before = await readFile(bin(".local", "bin", "factory"), "utf8");
    const backups = await readdir(join(root, "backups"));
    out.length = 0;
    expect(await run("sync", launcher)).toBe(0);
    expect(out).toContain(`launcher: up to date (${bin(".local", "bin")})`);
    expect(await readFile(bin(".local", "bin", "factory"), "utf8")).toBe(before);
    // Only the agent step could add a backup; the launcher added none.
    expect((await readdir(join(root, "backups"))).length).toBe(backups.length);
  });

  it("sync keeps using the folder that already holds our launcher when it is on PATH", async () => {
    await run("install", launcherEnv(bin("bin")));
    expect(await run("sync", launcherEnv(bin(".local", "bin"), bin("bin")))).toBe(0);
    expect(await folderFiles(bin(".local", "bin"))).toEqual([]);
  });

  it("a foreign factory file is never overwritten, is reported and does not fail the install", async () => {
    await mkdir(bin(".local", "bin"), { recursive: true });
    await writeFile(bin(".local", "bin", "factory"), "#!/bin/sh\necho mine\n");
    expect(await run("install", launcherEnv(bin(".local", "bin")))).toBe(0);
    expect(await readFile(bin(".local", "bin", "factory"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(out).toContain(`launcher: ${bin(".local", "bin", "factory")} is not ours, left as it is`);
    expect(err).toEqual([]);
  });

  it("--dry-run writes nothing and lists what it would write", async () => {
    expect(await run("install", launcherEnv(bin(".local", "bin")), "codex", true)).toBe(0);
    expect(await exists(bin(".local"))).toBe(false);
    for (const name of names) expect(out).toContain(`launcher: would write ${bin(".local", "bin", name)}`);
  });

  it("a stale launcher of ours from another checkout is rewritten by sync", async () => {
    const other = join(root, "other checkout");
    await run("install", launcherEnv(bin(".local", "bin")), "codex", false, other);
    const stale = await readFile(bin(".local", "bin", windows ? "factory-launcher.mjs" : "factory"), "utf8");
    expect(stale).toContain(other.replace(/\\/g, "/"));
    expect(await run("sync", launcherEnv(bin(".local", "bin")))).toBe(0);
    const fresh = await readFile(bin(".local", "bin", windows ? "factory-launcher.mjs" : "factory"), "utf8");
    expect(fresh).toContain(checkout.replace(/\\/g, "/"));
    expect(fresh).not.toContain("other checkout");
    expect(out.some((l) => l.includes("kept modified"))).toBe(false);
  });

  describe("with PATH entries wrapped in double quotes (sync and doctor read PATH the same way)", () => {
    // Quotes only mean something on Windows; elsewhere the entry stays plain, and both commands must still agree.
    const quoted = (...folders: string[]): LauncherEnv => launcherEnv(...folders.map((f) => (windows ? `"${f}"` : f)));
    const npmFolder = () => (windows ? bin("AppData", "Roaming", "npm") : bin("bin"));

    it("a stale launcher of ours in a quoted npm folder is rewritten in place by sync, then doctor is ok", async () => {
      const npm = npmFolder();
      await run("install", launcherEnv(npm), "codex", false, join(root, "other checkout"));
      const file = join(npm, windows ? "factory-launcher.mjs" : "factory");
      expect(await readFile(file, "utf8")).toContain("other checkout");
      expect(await run("sync", quoted(npm))).toBe(0);
      expect(await readFile(file, "utf8")).not.toContain("other checkout");
      expect(await folderFiles(bin(".local", "bin"))).toEqual([]);
      expect(await doctor(quoted(npm))).toMatchObject({ status: "ok" });
    });

    it("a quoted .local/bin is on PATH for sync and for doctor alike", async () => {
      expect(await run("install", quoted(bin(".local", "bin")))).toBe(0);
      expect(out.some((l) => l.includes("is not on PATH"))).toBe(false);
      expect((await folderFiles(bin(".local", "bin"))).sort()).toEqual([...names].sort());
      expect(await doctor(quoted(bin(".local", "bin")))).toMatchObject({ status: "ok" });
    });
  });

  it("a launcher edited by hand is kept as modified by sync", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    const file = bin(".local", "bin", "factory");
    await writeFile(file, (await readFile(file, "utf8")) + "# my tweak\n");
    out.length = 0;
    expect(await run("sync", launcher)).toBe(0);
    expect(out).toContain(`launcher: kept modified ${file}`);
    expect(await readFile(file, "utf8")).toContain("# my tweak");
  });

  it("restore undoes the launcher write", async () => {
    await run("install", launcherEnv(bin(".local", "bin")));
    const id = out.find((l) => l.startsWith("launcher:"))!.match(/backup (\S+) /)![1]!;
    for (const path of await new Backups(join(root, "backups")).restore(id)) expect(path).toBeTruthy();
    expect(await exists(bin(".local", "bin", "factory"))).toBe(false);
  });

  it("a write error is reported and gives exit 1", async () => {
    // The backup folder cannot be created because a file sits where it should go.
    await writeFile(join(root, "backups"), "not a folder");
    const failed = await launcherStep({ action: "install", home, factoryHome: checkout, dryRun: false, backups: new Backups(join(root, "backups")), launcher: launcherEnv(bin(".local", "bin")), out: (l) => out.push(l), err: (l) => err.push(l) });
    expect(failed).toBe(true);
    expect(err.some((l) => l.startsWith("launcher: not written: "))).toBe(true);
  });

  it("without the launcher input, install, sync and uninstall never write one", async () => {
    expect(await run("install", undefined)).toBe(0);
    expect(await run("sync", undefined)).toBe(0);
    expect(await run("uninstall", undefined)).toBe(0);
    expect(await exists(bin(".local"))).toBe(false);
    expect(out.some((l) => l.startsWith("launcher:"))).toBe(false);
  });
});

describe("entries that are not regular files are foreign (S4)", () => {
  const target = () => join(root, "target-file");
  const symlinkOk = async (to: string, at: string) => {
    await mkdir(dirname(at), { recursive: true });
    try {
      await symlink(to, at, "file");
      return true;
    } catch {
      console.warn("symlink test skipped: symlinks are not permitted here");
      return false;
    }
  };
  const cases: { name: string; make: (file: string) => Promise<boolean>; untouched: (file: string) => Promise<void> }[] = [
    {
      name: "a broken symlink",
      make: (file) => symlinkOk(target(), file),
      untouched: async () => expect(await exists(target())).toBe(false),
    },
    {
      name: "a symlink to a foreign file",
      make: async (file) => {
        await writeFile(target(), "foreign\n");
        return symlinkOk(target(), file);
      },
      untouched: async () => expect(await readFile(target(), "utf8")).toBe("foreign\n"),
    },
    {
      name: "a directory",
      make: async (file) => {
        await mkdir(file, { recursive: true });
        return true;
      },
      untouched: async (file) => expect((await stat(file)).isDirectory()).toBe(true),
    },
  ];
  for (const c of cases) {
    it(`${c.name} named factory is left as it is by install and uninstall, with exit 0`, async () => {
      const file = bin(".local", "bin", "factory");
      if (!(await c.make(file))) return;
      const launcher = launcherEnv(bin(".local", "bin"));
      expect(await run("install", launcher)).toBe(0);
      expect(out).toContain(`launcher: ${file} is not ours, left as it is`);
      expect(err).toEqual([]);
      await c.untouched(file);
      expect((await lstat(file)).isFile()).toBe(false);
      out.length = 0;
      expect(await run("uninstall", launcher)).toBe(0);
      expect(err).toEqual([]);
      await c.untouched(file);
      expect(await exists(file) || (await lstat(file).then(() => true, () => false))).toBe(true);
    });
  }

  it.skipIf(windows || process.getuid?.() === 0)("an unreadable file named factory is not overwritten", async () => {
    const file = bin(".local", "bin", "factory");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "secret\n");
    await chmod(file, 0o000);
    expect(await run("install", launcherEnv(bin(".local", "bin")))).toBe(0);
    expect(out).toContain(`launcher: ${file} is not ours, left as it is`);
    await chmod(file, 0o600);
    expect(await readFile(file, "utf8")).toBe("secret\n");
  });

  for (const c of cases.filter(({ name }) => name !== "a symlink to a foreign file")) {
    it(`doctor names ${c.name} at the launcher's own name instead of blaming PATH or asking only for sync`, async () => {
      const file = bin(".local", "bin", windows ? "factory.cmd" : "factory");
      if (!(await c.make(file))) return;
      const launcher = launcherEnv(bin(".local", "bin"));
      const blocked = { name: "launcher", status: "warn", detail: `${file} is not ours and setup leaves it alone; remove or move it, then run factory setup sync` };
      expect(await doctor(launcher)).toEqual(blocked);
      expect(await run("install", launcher)).toBe(0);
      expect(await doctor(launcher)).toEqual(blocked);
      await c.untouched(file);
    });
  }

  it("doctor asks to remove a foreign companion file before sync, which alone would leave it", async () => {
    await run("install", launcherEnv(bin(".local", "bin")));
    if (!windows) return;
    const companion = bin(".local", "bin", "factory");
    await rm(companion);
    await mkdir(companion);
    const check = await doctor(launcherEnv(bin(".local", "bin")));
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("not ours");
    expect(check?.detail).toBe(`${companion} is not ours and setup leaves it alone; remove or move it, then run factory setup sync`);
  });
});

describe("setup uninstall (S5)", () => {
  it("removes the launcher once no agent has the harness left", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher, "codex,opencode");
    expect(await run("uninstall", launcher, "codex")).toBe(0);
    expect(await folderFiles(bin(".local", "bin"))).toEqual([...names].sort());
    out.length = 0;
    expect(await run("uninstall", launcher, "opencode")).toBe(0);
    expect(await folderFiles(bin(".local", "bin"))).toEqual([]);
    expect(out.some((l) => /^launcher: \d file\(s\) removed, backup /.test(l))).toBe(true);
  });

  it("--dry-run lists the launcher removal and keeps the files", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    out.length = 0;
    await run("uninstall", launcher, "codex", true);
    for (const name of names) expect(out).toContain(`launcher: would delete ${bin(".local", "bin", name)}`);
    expect(await folderFiles(bin(".local", "bin"))).toHaveLength(names.length);
  });

  it("keeps a modified launcher and a foreign one", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    const file = bin(".local", "bin", "factory");
    await writeFile(file, (await readFile(file, "utf8")) + "# my tweak\n");
    out.length = 0;
    expect(await run("uninstall", launcher)).toBe(0);
    expect(out).toContain(`launcher: kept modified ${file}`);
    expect(await exists(file)).toBe(true);
  });

  it("a retry reaches a launcher left behind after the agents are gone", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    await rm(bin(".local", "bin", "factory")).catch(() => {});
    await run("uninstall", undefined);
    // The agents are gone and only the launcher remains: another uninstall still removes it.
    await run("install", launcher);
    await run("uninstall", undefined);
    expect(await folderFiles(bin(".local", "bin"))).not.toEqual([]);
    out.length = 0;
    expect(await run("uninstall", launcher)).toBe(0);
    expect(await folderFiles(bin(".local", "bin"))).toEqual([]);
  });

  it("with nothing left anywhere it still says no agent has the harness", async () => {
    expect(await run("uninstall", launcherEnv(bin(".local", "bin")))).toBe(1);
    expect(err.join("\n")).toContain("None of the requested agents has the harness installed");
  });
});

describe("setup doctor (S6, S7)", () => {
  it("without the launcher input there is no launcher check", async () => {
    expect(await doctor(undefined)).toBeUndefined();
  });

  it("is ok when factory on PATH resolves to our up-to-date launcher, and writes nothing", async () => {
    const launcher = launcherEnv(bin(".local", "bin"));
    await run("install", launcher);
    const before = await readdir(root);
    const check = await doctor(launcher);
    expect(check?.status).toBe("ok");
    expect(check?.detail).toContain(checkout);
    expect(await readdir(root)).toEqual(before);
  });

  it("warns when missing", async () => {
    const check = await doctor(launcherEnv(bin(".local", "bin")));
    expect(check).toMatchObject({ status: "warn", detail: "missing; run factory setup sync" });
  });

  it("warns when installed in a folder that is not on PATH", async () => {
    await run("install", launcherEnv());
    const check = await doctor(launcherEnv());
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("not on PATH");
  });

  it("warns when it points at another checkout", async () => {
    await run("install", launcherEnv(bin(".local", "bin")), "codex", false, join(root, "other"));
    const check = await doctor(launcherEnv(bin(".local", "bin")));
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("points at another checkout");
    expect(check?.detail).toContain("factory setup sync");
  });

  it("warns when another file shadows it, and never fails the doctor", async () => {
    const shadow = join(root, "shadow");
    await mkdir(shadow, { recursive: true });
    await writeFile(join(shadow, windows ? "factory.cmd" : "factory"), "echo other\n");
    if (!windows) await chmod(join(shadow, "factory"), 0o755);
    await run("install", launcherEnv(bin(".local", "bin")));
    const check = await doctor(launcherEnv(shadow, bin(".local", "bin")));
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("not the factory launcher");
  });
});

describe("setup doctor with the package manager's own shim first on PATH", () => {
  const PACKAGE = "@acme/ai-factory";
  // An installed package (dist/cli.js, no src) under an npm-style prefix.
  async function npmPackage(prefixFolder: string, nodeModules: string, name = PACKAGE) {
    const pkg = join(nodeModules, ...name.split("/"));
    await mkdir(join(pkg, "dist"), { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0", bin: { factory: "dist/cli.js" } }));
    await writeFile(join(pkg, "dist", "cli.js"), "console.log('factory');\n");
    await mkdir(prefixFolder, { recursive: true });
    return pkg;
  }
  const cmdShim = (ref: string) =>
    ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "", `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${ref}" %*`, ""].join("\r\n");
  const shShim = (ref: string) => `#!/bin/sh\nbasedir=$(dirname "$0")\nexec node  "$basedir/${ref.replace(/\\/g, "/")}" "$@"\n`;
  const warning = (file: string) => ({ status: "warn", detail: `${file} comes first on PATH and is not the factory launcher; remove it or put the launcher folder first` });

  it.skipIf(!windows)("is ok when factory.cmd is npm's shim for the installed package", async () => {
    const prefix = join(root, "npm-prefix");
    const pkg = await npmPackage(prefix, join(prefix, "node_modules"));
    const shim = join(prefix, "factory.cmd");
    await writeFile(shim, cmdShim("node_modules\\@acme\\ai-factory\\dist\\cli.js"));
    await writeFile(join(prefix, "factory"), shShim("node_modules/@acme/ai-factory/dist/cli.js"));
    const check = await launcherCheck(home, pkg, launcherEnv(prefix));
    expect(check.status).toBe("ok");
    expect(check.detail).toContain(shim);
    expect(check.detail).toContain("package manager");
  });

  it.skipIf(windows)("is ok when factory is npm's symlink to the installed package's bin file", async () => {
    const prefix = join(root, "npm-prefix");
    const pkg = await npmPackage(join(prefix, "bin"), join(prefix, "lib", "node_modules"));
    const link = join(prefix, "bin", "factory");
    await symlink(join(pkg, "dist", "cli.js"), link);
    const check = await launcherCheck(home, pkg, launcherEnv(join(prefix, "bin")));
    expect(check.status).toBe("ok");
    expect(check.detail).toContain(link);
    expect(check.detail).toContain("package manager");
  });

  it("keeps the warning for a foreign factory file that does not reference the package", async () => {
    const prefix = join(root, "npm-prefix");
    const pkg = await npmPackage(prefix, join(prefix, "node_modules"));
    const file = join(prefix, windows ? "factory.cmd" : "factory");
    await writeFile(file, windows ? "@echo other\r\n" : "#!/bin/sh\necho other\n");
    if (!windows) await chmod(file, 0o755);
    expect(await launcherCheck(home, pkg, launcherEnv(prefix))).toEqual(warning(file));
  });

  it("keeps the warning for a shim that runs a different package or another install path", async () => {
    const prefix = join(root, "npm-prefix");
    const pkg = await npmPackage(prefix, join(prefix, "node_modules"));
    const otherPkg = await npmPackage(join(root, "other-prefix"), join(root, "other-prefix", "node_modules"), "@someone/else");
    const file = join(prefix, windows ? "factory.cmd" : "factory");
    if (windows) {
      await writeFile(file, cmdShim("node_modules\\@someone\\else\\dist\\cli.js"));
      expect(await launcherCheck(home, pkg, launcherEnv(prefix))).toEqual(warning(file));
      await writeFile(file, cmdShim("..\\other-prefix\\node_modules\\@acme\\ai-factory\\dist\\cli.js"));
    } else {
      await mkdir(join(prefix, "bin"), { recursive: true });
      const link = join(prefix, "bin", "factory");
      await symlink(join(otherPkg, "dist", "cli.js"), link);
      expect(await launcherCheck(home, pkg, launcherEnv(join(prefix, "bin")))).toEqual(warning(link));
      return;
    }
    expect(await launcherCheck(home, pkg, launcherEnv(prefix))).toEqual(warning(file));
  });

  it("keeps the warning when the home is not an installed package, even with an npm-looking shim", async () => {
    const prefix = join(root, "npm-prefix");
    const pkg = await npmPackage(prefix, join(prefix, "node_modules"));
    await mkdir(join(pkg, "src"), { recursive: true });
    await writeFile(join(pkg, "src", "cli.ts"), "export {};\n");
    let file: string;
    if (windows) {
      file = join(prefix, "factory.cmd");
      await writeFile(file, cmdShim("node_modules\\@acme\\ai-factory\\dist\\cli.js"));
    } else {
      await mkdir(join(prefix, "bin"), { recursive: true });
      file = join(prefix, "bin", "factory");
      await symlink(join(pkg, "dist", "cli.js"), file);
    }
    expect(await launcherCheck(home, pkg, launcherEnv(windows ? prefix : join(prefix, "bin")))).toEqual(warning(file));
  });
});

// The launcher really runs: from another folder, with a checkout path that has a space, a % and an accent, and a
// `node` planted in the working folder that must never run. The fake tsx prints its arguments and exits 7.
describe("the generated launcher runs the checkout (S3)", () => {
  const gitBash = windows ? "C:\\Program Files\\Git\\bin\\bash.exe" : "sh";
  const hasShell = !windows || existsSync(gitBash);
  const args = ["status", "two words", "it's", 'say "hi"', "a&b", "!x!", "50%"];

  async function install() {
    expect(await run("install", launcherEnv(bin(".local", "bin")))).toBe(0);
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    const planted = windows ? ["node.bat", "node.cmd", "node.exe"] : ["node"];
    for (const name of planted) await writeFile(join(elsewhere, name), windows ? "@echo PLANTED\r\n" : "#!/bin/sh\necho PLANTED\n");
    if (!windows) await chmod(join(elsewhere, "node"), 0o755);
    return elsewhere;
  }
  // The user's own shell may already set NoDefaultCurrentDirectoryInExePath, which would hide a missing guard.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"));
  const check = (result: ReturnType<typeof spawnSync>, cwd: string, count = args.length) => {
    expect(String(result.stderr)).toBe("");
    expect(String(result.stdout)).not.toContain("PLANTED");
    expect(result.status).toBe(7);
    const printed = JSON.parse(String(result.stdout).trim().split(/\r?\n/).pop()!) as { args: string[]; cwd: string };
    expect(printed.args).toEqual(args.slice(0, count));
    expect(printed.cwd.toLowerCase()).toBe(cwd.toLowerCase());
  };

  it.skipIf(!hasShell)("the sh launcher passes arguments, cwd and the exit code", async () => {
    const elsewhere = await install();
    // An absolute path: the child PATH below has no folder with sh in it.
    const sh = windows ? gitBash : "/bin/sh";
    // The PATH has an empty entry first: that means the working folder, where a node is planted.
    const result = spawnSync(sh, [bin(".local", "bin", "factory"), ...args.slice(0, windows ? 2 : args.length)], { cwd: elsewhere, encoding: "utf8", env: { ...process.env, PATH: `:${windows ? nodeDir.replace(/^(\w):/, (_m, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/") : nodeDir}` } });
    // Git Bash on Windows re-parses its own command line, so only the plain words are compared there.
    check(result, elsewhere, windows ? 2 : args.length);
  });

  it.skipIf(!windows)("factory.cmd passes arguments, cwd and the exit code through cmd.exe", async () => {
    const elsewhere = await install();
    const line = `""${bin(".local", "bin", "factory.cmd")}" ${args.slice(0, 3).map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}"`;
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", line], { cwd: elsewhere, encoding: "utf8", windowsVerbatimArguments: true, env: { ...cleanEnv(), PATH: `${nodeDir};${process.env.SystemRoot}\\System32` } });
    check(result, elsewhere, 3);
  });

  // Uninstall run through factory.cmd deletes it while cmd.exe is still running it.
  it.skipIf(!windows).each([0, 7])("factory.cmd keeps exit code %i and prints nothing else when the command deletes it", async (code) => {
    const elsewhere = await install();
    const cmd = bin(".local", "bin", "factory.cmd");
    await writeFile(join(checkout, "node_modules", "tsx", "dist", "cli.mjs"), `import { rmSync } from "node:fs";\nrmSync(process.argv[5]);\nprocess.exit(${code});\n`);
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${cmd}" "${cmd}""`], { cwd: elsewhere, encoding: "utf8", windowsVerbatimArguments: true, env: { ...cleanEnv(), PATH: `${nodeDir};${process.env.SystemRoot}\\System32` } });
    expect(await exists(cmd)).toBe(false);
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({ status: code, stdout: "", stderr: "" });
  });

  it.skipIf(!windows)("factory.cmd called from another batch file returns to it with the exit code and leaves its variables alone", async () => {
    const elsewhere = await install();
    await writeFile(join(elsewhere, "outer.cmd"), `@echo off\r\ncall "%LAUNCHER%" status >NUL\r\necho after %ERRORLEVEL% [%FACTORY_NODE%]\r\nexit /b 5\r\n`);
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", ".\\outer.cmd"], { cwd: elsewhere, encoding: "utf8", windowsVerbatimArguments: true, env: { ...cleanEnv(), LAUNCHER: bin(".local", "bin", "factory.cmd"), PATH: `${nodeDir};${process.env.SystemRoot}\\System32` } });
    expect({ status: result.status, stdout: result.stdout.trim(), stderr: result.stderr }).toEqual({ status: 5, stdout: "after 7 []", stderr: "" });
  });

  it.skipIf(!windows)("factory.cmd without node.exe on PATH says so, exits 127 and never runs one from the working folder", async () => {
    const elsewhere = await install();
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `""${bin(".local", "bin", "factory.cmd")}" status"`], { cwd: elsewhere, encoding: "utf8", windowsVerbatimArguments: true, env: { ...cleanEnv(), PATH: `${process.env.SystemRoot}\\System32` } });
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr.trim() }).toEqual({ status: 127, stdout: "", stderr: "factory: node.exe was not found on PATH" });
  });

  it.skipIf(!windows)("factory.cmd keeps ! and quotes in arguments", async () => {
    const elsewhere = await install();
    const line = `""${bin(".local", "bin", "factory.cmd")}" "it's ok" !x! "50%"`;
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", line], { cwd: elsewhere, encoding: "utf8", windowsVerbatimArguments: true, env: { ...cleanEnv(), PATH: `${nodeDir};${process.env.SystemRoot}\\System32` } });
    const printed = JSON.parse(String(result.stdout).trim().split(/\r?\n/).pop()!) as { args: string[] };
    expect(printed.args).toEqual(["it's ok", "!x!", "50%"]);
    expect(result.status).toBe(7);
  });
});
