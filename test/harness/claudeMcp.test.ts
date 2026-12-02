import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cmdExePath, pathEntryFolders, runProcess, windowsSystem32Path } from "../../src/adapters/commandRunner.ts";
import { resolveOnPath, runCommand } from "../../src/harness/claudeMcp.ts";

/**
 * The real runner against a fake program that records its arguments: an npm-style `.cmd` shim on Windows (the case
 * execFile cannot start without a shell), a shell script elsewhere. The name is unique so a real `claude` never runs.
 */
const FAKE = "factory-fake-claude";
let dir: string;
let originalPath: string | undefined;
beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "factory-claude-mcp-")), "bin with space");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "record.js"),
    'require("fs").writeFileSync(require("path").join(__dirname, "args.json"), JSON.stringify(process.argv.slice(2)));\nprocess.exit(process.argv.includes("fail") ? 3 : 0);\n',
  );
  if (process.platform === "win32") {
    await writeFile(join(dir, `${FAKE}.cmd`), `@echo off\r\nnode "%~dp0record.js" %*\r\n`);
  } else {
    await writeFile(join(dir, FAKE), `#!/bin/sh\nexec node "$(dirname "$0")/record.js" "$@"\n`);
    await chmod(join(dir, FAKE), 0o755);
  }
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${originalPath ?? ""}`;
});
afterEach(async () => {
  process.env.PATH = originalPath;
  await rm(join(dir, ".."), { recursive: true, force: true });
});

const recorded = async () => JSON.parse(await readFile(join(dir, "args.json"), "utf8")) as string[];

describe("the claude command runner", () => {
  it("passes every argument through unchanged, spaces and shell characters included", async () => {
    const args = ["mcp", "add", "--scope", "user", "ai-factory-memory", "--", "node", "C:/Program Files/a & b (x)/cli.mjs", "x|y<z>^w", "!PATH!", "mcp"];
    await runCommand(FAKE, args);
    expect(await recorded()).toEqual(args);
  });

  it("rejects when the program exits non-zero", async () => {
    await expect(runCommand(FAKE, ["fail"])).rejects.toThrow();
  });

  it.runIf(process.platform === "win32")("refuses arguments cmd.exe would expand instead of running them", async () => {
    await expect(runCommand(FAKE, ["%PATH%"])).rejects.toThrow(/cannot pass .* safely through cmd\.exe/);
    await expect(runCommand(FAKE, ['a"b'])).rejects.toThrow(/cannot pass .* safely through cmd\.exe/);
    await expect(readFile(join(dir, "args.json"))).rejects.toThrow();
  });
});

describe("the process runner", () => {
  const ECHO = "factory-fake-echo";
  beforeEach(async () => {
    // Prints its arguments and stdin on stdout, a line on stderr, and exits with the code given as first argument.
    await writeFile(
      join(dir, "echo.js"),
      'let input = "";\nprocess.stdin.on("data", (d) => (input += d)).on("end", () => {\n  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }));\n  process.stderr.write("tail of stderr");\n  process.exit(Number(process.argv[2]));\n});\n',
    );
    if (process.platform === "win32") {
      await writeFile(join(dir, `${ECHO}.cmd`), `@echo off\r\nnode "%~dp0echo.js" %*\r\n`);
    } else {
      await writeFile(join(dir, ECHO), `#!/bin/sh\nexec node "$(dirname "$0")/echo.js" "$@"\n`);
      await chmod(join(dir, ECHO), 0o755);
    }
  });

  it("passes the arguments and stdin unchanged, in the given folder, and returns the exit code and both outputs", async () => {
    const args = ["0", "C:/Program Files/a & b (x)/x.json", "x|y<z>^w", "-"];
    const input = 'a prompt with "quotes", %PATH% and\nnew lines';
    const r = await runProcess(ECHO, args, { input, cwd: dir, timeoutMs: 30_000 });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ args, input, cwd: dir });
    expect(r.stderr).toBe("tail of stderr");
  });

  it("resolves with a non-zero exit code instead of rejecting", async () => {
    const r = await runProcess(ECHO, ["3"], { timeoutMs: 30_000 });
    expect(r.code).toBe(3);
    expect(r.stderr).toBe("tail of stderr");
  });

  it("rejects when the program is not on PATH", async () => {
    await expect(runProcess("factory-missing-program", [], { timeoutMs: 30_000 })).rejects.toThrow();
  });
});

/**
 * Windows `where` searches the current folder before PATH, so a `claude.cmd` planted there would run with the user's
 * rights. The resolver reads only the absolute PATH folders; these tests plant a decoy in a folder the lookup must skip.
 */
describe("resolving a command on PATH", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "factory-resolve-"));
    await mkdir(join(root, "cwd"));
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "cwd", "claude.cmd"), "@echo off\r\n");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("returns the PATH match, read from the Path casing, and skips empty and relative entries", async () => {
    await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
    const env = { Path: [".", "cwd", "", join(root, "bin")].join(";"), PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    expect(await resolveOnPath("claude", env, "win32")).toBe(join(root, "bin", "claude.cmd"));
  });

  it("returns nothing when no absolute PATH folder has the command", async () => {
    expect(await resolveOnPath("claude", { PATH: `.;cwd;${join(root, "bin")}` }, "win32")).toBeUndefined();
    expect(await resolveOnPath("claude", {}, "win32")).toBeUndefined();
  });

  it("strips one pair of double quotes from a Windows PATH entry before checking it", async () => {
    await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
    expect(await resolveOnPath("claude", { PATH: `"${join(root, "bin")}"` }, "win32")).toBe(join(root, "bin", "claude.cmd"));
    expect(await resolveOnPath("claude", { PATH: `.;"${join(root, "bin")}";x` }, "win32")).toBe(join(root, "bin", "claude.cmd"));
  });

  it("keeps skipping unbalanced, empty, relative and doubly quoted entries after the quotes are stripped", async () => {
    await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
    const bin = join(root, "bin");
    for (const entry of [`"${bin}`, `${bin}"`, '""', '"cwd"', '".\\cwd"', `""${bin}""`, `"${bin}"x`, '"C:\\a"\\"b"']) {
      expect(await resolveOnPath("claude", { PATH: entry }, "win32"), entry).toBeUndefined();
    }
    // A UNC entry is absolute with or without quotes, so quoting it changes nothing.
    const unc = "\\\\factory-no-such-host\\share\\bin";
    expect(await resolveOnPath("claude", { PATH: `"${unc}"` }, "win32")).toBe(await resolveOnPath("claude", { PATH: unc }, "win32"));
  });

  it("never trusts a PATH entry with three or more leading slashes, which collapse to a drive-rooted path", () => {
    // Backslash-led entries are rejected on every host.
    expect(pathEntryFolders('"\\\\\\x\\bin";"\\//x"', "win32")).toEqual([]);
    // A POSIX host that simulates win32 also takes its own absolute paths (see pathEntryFolders), so these are Windows-only.
    if (process.platform === "win32") expect(pathEntryFolders('"///x/bin";"////x";"//\\\\x"', "win32")).toEqual([]);
    expect(pathEntryFolders('"//host/share";"\\\\host\\share"', "win32")).toEqual(["//host/share", "\\\\host\\share"]);
  });

  it("never trusts a quoted drive-rooted PATH entry, which follows the current drive", async () => {
    expect(pathEntryFolders('"\\x\\bin";"\\"', "win32")).toEqual([]);
    // On a POSIX host simulating win32 "/x/bin" is its own absolute path, so rejecting it is a Windows-only rule.
    if (process.platform === "win32") expect(pathEntryFolders('"/x/bin"', "win32")).toEqual([]);
    expect(pathEntryFolders('"C:\\x\\bin";"d:/x";"\\\\host\\share\\bin";"\\\\?\\C:\\bin"', "win32")).toEqual([
      "C:\\x\\bin",
      "d:/x",
      "\\\\host\\share\\bin",
      "\\\\?\\C:\\bin",
    ]);
    if (process.platform !== "win32") return;
    await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
    // From a folder on the same drive the folder without its drive exists, so a lookup that trusted it would find the file.
    const rooted = join(root, "bin").slice(2);
    const originalCwd = process.cwd();
    process.chdir(root);
    try {
      expect(await resolveOnPath("claude", { PATH: rooted }, "win32")).toBe(join(rooted, "claude.cmd"));
      expect(await resolveOnPath("claude", { PATH: `"${rooted}"` }, "win32")).toBeUndefined();
      expect(await resolveOnPath("claude", { PATH: `"${rooted.replace(/\\/g, "/")}"` }, "win32")).toBeUndefined();
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("does not strip quotes on POSIX, where they are legal path characters", async () => {
    expect(pathEntryFolders('/q/"a"/b:"/x":/y', "linux")).toEqual(['/q/"a"/b', "/y"]);
    if (process.platform === "win32") return;
    await mkdir(join(root, '"q"'));
    await writeFile(join(root, '"q"', "claude"), "");
    expect(await resolveOnPath("claude", { PATH: join(root, '"q"') }, "linux")).toBe(join(root, '"q"', "claude"));
    expect(await resolveOnPath("claude", { PATH: `"${join(root, "bin")}"` }, "linux")).toBeUndefined();
  });

  it("follows PATH order and then PATHEXT order, skipping extensions it cannot run", async () => {
    await mkdir(join(root, "bin2"));
    await writeFile(join(root, "bin", "claude.ps1"), "");
    await writeFile(join(root, "bin2", "claude.bat"), "");
    await writeFile(join(root, "bin2", "claude.exe"), "");
    const env = { PATH: [join(root, "bin"), join(root, "bin2")].join(";"), PATHEXT: ".PS1;.BAT;.EXE" };
    expect(await resolveOnPath("claude", env, "win32")).toBe(join(root, "bin2", "claude.bat"));
  });

  it("builds the System32 path from an absolute SystemRoot, else windir, else C:\\Windows, never a bare name", () => {
    expect(windowsSystem32Path("cmd.exe", { SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\cmd.exe");
    expect(windowsSystem32Path("cmd.exe", { SystemRoot: "Win", windir: "E:\\W" })).toBe("E:\\W\\System32\\cmd.exe");
    expect(windowsSystem32Path("taskkill.exe", { SystemRoot: "", windir: "." })).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(windowsSystem32Path("cmd.exe", {})).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("trusts ComSpec only when it is absolute, otherwise uses the System32 copy", () => {
    expect(cmdExePath({ ComSpec: "D:\\X\\mycmd.exe", SystemRoot: "D:\\Win" })).toBe("D:\\X\\mycmd.exe");
    expect(cmdExePath({ ComSpec: "cmd.exe", SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\cmd.exe");
    expect(cmdExePath({ ComSpec: ".\\cmd.exe" })).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(cmdExePath({})).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("never trusts drive-rooted paths, which follow the current drive, for ComSpec, SystemRoot and windir", () => {
    for (const rooted of ["\\evil", "/evil", "\\x\\cmd.exe"]) {
      const system32 = "C:\\Windows\\System32\\cmd.exe";
      expect(cmdExePath({ ComSpec: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { SystemRoot: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { windir: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { SystemRoot: rooted, windir: "E:\\W" }), rooted).toBe("E:\\W\\System32\\cmd.exe");
    }
    expect(cmdExePath({ ComSpec: "\\\\host\\share\\cmd.exe" })).toBe("\\\\host\\share\\cmd.exe");
    expect(cmdExePath({ ComSpec: "C:/Windows/System32/cmd.exe" })).toBe("C:/Windows/System32/cmd.exe");
  });

  it("never trusts three or more leading slashes, which collapse to a drive-rooted path, for ComSpec, SystemRoot and windir", () => {
    for (const rooted of ["\\\\\\x", "///x", "\\//x", "////x\\cmd.exe"]) {
      const system32 = "C:\\Windows\\System32\\cmd.exe";
      expect(cmdExePath({ ComSpec: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { SystemRoot: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { windir: rooted }), rooted).toBe(system32);
      expect(windowsSystem32Path("cmd.exe", { SystemRoot: rooted, windir: "E:\\W" }), rooted).toBe("E:\\W\\System32\\cmd.exe");
    }
    expect(cmdExePath({ ComSpec: "\\\\?\\C:\\Windows\\System32\\cmd.exe" })).toBe("\\\\?\\C:\\Windows\\System32\\cmd.exe");
  });

  describe.runIf(process.platform === "win32")("with the real runner", () => {
    it("never runs a cmd.exe planted in the current folder when ComSpec is unset", async () => {
      await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
      // The planted "cmd.exe" is node itself preloading a marker script; the real cmd.exe ignores NODE_OPTIONS.
      await copyFile(process.execPath, join(root, "cwd", "cmd.exe"));
      await writeFile(join(root, "marker.js"), `require("fs").writeFileSync(${JSON.stringify(join(root, "ran.txt"))}, "planted");\n`);
      const saved = {
        ComSpec: process.env.ComSpec,
        PATH: process.env.PATH,
        NODE_OPTIONS: process.env.NODE_OPTIONS,
        NoDefaultCurrentDirectoryInExePath: process.env.NoDefaultCurrentDirectoryInExePath,
      };
      const originalCwd = process.cwd();
      process.chdir(join(root, "cwd"));
      delete process.env.ComSpec;
      // This variable makes Windows skip the current folder, which would hide the very bug the test is about.
      delete process.env.NoDefaultCurrentDirectoryInExePath;
      process.env.PATH = join(root, "bin");
      process.env.NODE_OPTIONS = `--require ${JSON.stringify(join(root, "marker.js"))}`;
      try {
        await runCommand("claude", []).catch(() => undefined);
        await expect(readFile(join(root, "ran.txt"))).rejects.toThrow();
        await runCommand("claude", []);
      } finally {
        process.chdir(originalCwd);
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });
  });

  describe.runIf(process.platform === "win32")("with the real runner", () => {
    let originalCwd: string;
    let originalPath: string | undefined;
    beforeEach(() => {
      originalCwd = process.cwd();
      originalPath = process.env.PATH;
      process.chdir(join(root, "cwd"));
    });
    afterEach(() => {
      process.chdir(originalCwd);
      process.env.PATH = originalPath;
    });

    it("picks the PATH copy over the one in the current folder", async () => {
      await writeFile(join(root, "bin", "claude.cmd"), "@echo off\r\n");
      process.env.PATH = [".", "..\\cwd", join(root, "bin")].join(";");
      expect(await resolveOnPath("claude", process.env, "win32")).toBe(join(root, "bin", "claude.cmd"));
    });

    it("rejects with not found on PATH even though the current folder has the command", async () => {
      await writeFile(join(root, "cwd", "factory-planted.cmd"), `@echo off\r\necho planted> "%~dp0ran.txt"\r\n`);
      // System32 stays on PATH so a `where` lookup would run and find the planted copy.
      process.env.PATH = [".", join(root, "bin"), dirname(process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe")].join(";");
      await expect(runCommand("factory-planted", [])).rejects.toThrow(/factory-planted not found .* on PATH/);
      await expect(readFile(join(root, "cwd", "ran.txt"))).rejects.toThrow();
    });
  });
});
