import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { Backups } from "../../src/harness/backups.ts";
import { ConfigApp } from "../../src/tui/ConfigApp.tsx";
import { editValue, initialModel, isPaintedWrite, printable, reduce, type KeyInfo, type Model } from "../../src/tui/navigation.ts";
import { bindActions, type TuiActions, type TuiEnv } from "../../src/tui/state.ts";

/** The advisories of issue #60 and the follow-ups of later reviews of the factory config screens. */

const DOWN = "\u001B[B";
const ENTER = "\r";
const BACKSPACE = "\u007F";

let root: string;
let home: string;
let env: TuiEnv;
let registry: ProjectRegistry;
const settingsFile = () => join(root, "harness.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-tui-adv-"));
  home = join(root, "home");
  await mkdir(home);
  expect(resolve(home)).not.toBe(resolve(homedir()));
  await writeFile(join(root, "personal.md"), "Mine.\n");
  env = {
    home,
    backups: new Backups(join(root, "backups")),
    planOptions: { factoryHome: join(root, "factory"), personalFile: join(root, "personal.md"), settingsFile: settingsFile() },
    factoryHome: join(root, "factory"),
    notesFile: join(root, "notes.db"),
    nodeVersion: "v22.13.0",
    hasCommand: async (command) => command === "git",
    projects: (registry = new ProjectRegistry(join(root, "projects.json"))),
    cwd: root,
  };
});
afterEach(async () => {
  cleanup();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function tree(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else files.push(relative(dir, full).replace(/\\/g, "/"));
    }
  };
  await walk(dir);
  return files.sort();
}

async function frameWhere(lastFrame: () => string | undefined, check: (frame: string) => boolean): Promise<string> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const frame = lastFrame() ?? "";
    if (check(frame)) return frame;
    if (Date.now() > deadline) throw new Error(`frame never matched:\n${frame}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const squash = (text: string) => text.replace(/\s+/g, "");
/** Whitespace-blind, so a wrap anywhere inside the text (a temp path of 5-150 characters) still matches. */
const hasWrapped = (text: string) => (frame: string) => squash(frame).includes(squash(text));
const has = (text: string) => (frame: string) => frame.includes(text);

function open(actions: TuiActions = bindActions(env)) {
  const app = render(<ConfigApp actions={actions} />);
  return { ...app, frame: (check: (frame: string) => boolean) => frameWhere(app.lastFrame, check) };
}

const key: KeyInfo = { upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, return: false, escape: false, tab: false, shift: false, backspace: false, delete: false, ctrl: false, meta: false };

async function selectCell(app: ReturnType<typeof open>, subagent: string) {
  await app.frame(has("> claude-code"));
  app.stdin.write("2");
  await app.frame(has("Subagent models"));
  for (let i = 0; i < 20 && !(app.lastFrame() ?? "").includes(`> ${subagent} `); i++) {
    app.stdin.write(DOWN);
    await new Promise((r) => setTimeout(r, 30));
  }
  await app.frame(has(`> ${subagent} `));
}

const seedBuilder = (model = "opus") => writeFile(settingsFile(), `${JSON.stringify({ agents: { "factory-builder": { "claude-code": model } } }, null, 2)}\n`);

describe("issue #60", () => {
  it("1: a cell edited outside between the preview and y is not overwritten; a fresh preview asks again", async () => {
    await seedBuilder("opus");
    const app = open();
    await selectCell(app, "factory-builder");
    app.stdin.write(ENTER);
    await app.frame(has("current: opus"));
    app.stdin.write("haiku");
    await app.frame(has("haiku_"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to save it"));
    const outside = `${JSON.stringify({ agents: { "factory-builder": { "claude-code": "sonnet" } } }, null, 2)}\n`;
    await writeFile(settingsFile(), outside);
    app.stdin.write("y");
    const frame = await app.frame(hasWrapped("changed since the preview"));
    expect(squash(frame)).toContain(squash("factory-builder on claude-code: sonnet -> haiku"));
    expect(frame).toContain("Press y to save it");
    expect(await readFile(settingsFile(), "utf8")).toBe(outside);
    expect(await tree(join(root, "backups"))).toEqual([]);
    // The fresh preview is confirmed by its own y.
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    expect(JSON.parse(await readFile(settingsFile(), "utf8")).agents["factory-builder"]["claude-code"]).toBe("haiku");
  });

  it("2: clearing an entry that is already empty offers and saves nothing", async () => {
    const text = `${JSON.stringify({ style: "neutral", agents: {} }, null, 2)}\n`;
    await writeFile(settingsFile(), text);
    const app = open();
    await selectCell(app, "factory-builder");
    app.stdin.write(ENTER);
    await app.frame(has("Model for factory-builder on claude-code"));
    app.stdin.write(ENTER);
    const frame = await app.frame(has("Nothing to save"));
    expect(frame).toContain("Nothing to change: factory-builder already uses the default for claude-code.");
    expect(frame).not.toContain("Press y to save it");
    expect(await readFile(settingsFile(), "utf8")).toBe(text);
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("3: Backspace removes a whole character (an emoji, a flag, a family), and control characters are not accepted", () => {
    for (const glyph of ["👍", "👍🏽", "🇪🇸", "👨‍👩‍👧", "é"]) {
      expect(editValue(`a${glyph}`, false, { erase: true })).toEqual({ text: "a", selected: false });
    }
    expect(printable("a\u0085b\u009Fc\u0007d\u007Fe\u001B")).toBe("abcde");
    expect(editValue("x", false, { typed: printable("\u0085y") })).toEqual({ text: "xy", selected: false });
  });

  it("4: a model in harness.json that is not a string is reported as invalid, without showing its value", async () => {
    for (const agents of [{ "factory-builder": { "claude-code": 42 } }, { "factory-builder": "SECRET-TOKEN-1" }, "SECRET-TOKEN-2", { "factory-builder": { "claude-code": { x: "SECRET-TOKEN-3" } } }]) {
      await writeFile(settingsFile(), JSON.stringify({ agents }));
      const app = open();
      await app.frame(has("> claude-code"));
      app.stdin.write("2");
      const frame = await app.frame(hasWrapped("not a valid models map"));
      expect(frame).not.toContain("SECRET-TOKEN");
      expect(frame).not.toContain("Model for ");
      app.stdin.write(ENTER);
      await new Promise((r) => setTimeout(r, 60));
      expect(app.lastFrame()).not.toContain("Model for ");
      cleanup();
    }
  });

  it("5: an unreadable harness.json is reported, never shown as every model on default", async () => {
    await mkdir(settingsFile());
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    const frame = await app.frame(hasWrapped("cannot be read"));
    expect(squash(frame)).toContain(squash(settingsFile()));
    expect(frame).not.toContain("factory-builder");
    expect(frame).not.toMatch(/\bdefault\s+default\b/);
  });

  it("6: a broken projects.json never shows its text in the roles view", async () => {
    for (const text of ["{ SECRET-TOKEN-1 ", '{"projects": "SECRET-TOKEN-2"}', "[SECRET-TOKEN-3]"]) {
      await writeFile(join(root, "projects.json"), text);
      const app = open();
      await app.frame(has("> claude-code"));
      app.stdin.write("2");
      await app.frame(has("Subagent models"));
      app.stdin.write("p");
      const frame = await app.frame(hasWrapped("Could not read the registered projects"));
      expect(frame).not.toContain("SECRET-TOKEN");
      cleanup();
    }
  });

  it("7: a y that is ignored because the prompt was not painted says so, in all three previews, and writes nothing", () => {
    const ok = { code: 0, lines: [] };
    const previews: Model[] = [
      { ...initialModel, view: { kind: "preview", agent: "codex", action: "install", outcome: ok } },
      { ...initialModel, screen: "models", modelsView: { kind: "preview", typed: "x", preview: { file: "f", subagent: "s", agent: "codex", to: "x", changed: true, outcome: ok } } },
      { ...initialModel, screen: "checkpoint", checkView: { kind: "preview", preview: { choice: { scope: "global", mode: "off" }, file: "f", after: { on: false, decidedBy: "global" } as never, changed: true, outcome: ok } } },
    ];
    for (const model of previews) {
      const step = reduce(model, { type: "key", input: "y", key });
      expect(step.effects).toEqual([]);
      expect(step.model.ignoredConfirm).toBe(true);
      // The preview is still there, and the next painted prompt takes the next y.
      const painted = reduce(step.model, { type: "painted" }).model;
      expect(reduce(painted, { type: "key", input: "y", key }).effects).toHaveLength(1);
    }
  });

  it("7: the hint is on screen after the ignored y, and a prompt wrapped on a narrow terminal still counts as painted", async () => {
    // The wrap and the colors of a 12-column terminal split the prompt anywhere.
    expect(isPaintedWrite("\u001B[33mPress y to\u001B[39m\n\u001B[33msave it;\u001B[39m any")).toBe(true);
    expect(isPaintedWrite("Press y to\nrun it")).toBe(true);
    expect(isPaintedWrite("Press y to run")).toBe(false);
    expect(isPaintedWrite("Preview: nothing to confirm")).toBe(false);
  });

  it("7: under a held-back frame an early y shows the hint and runs nothing; the next y after the prompt runs once", async () => {
    class FakeStdin extends EventEmitter {
      isTTY = true;
      data: string | null = null;
      setEncoding = () => {}; setRawMode = () => {}; resume = () => {}; pause = () => {}; ref = () => {}; unref = () => {};
      read() {
        const data = this.data;
        this.data = null;
        return data;
      }
      write(data: string) {
        this.data = data;
        this.emit("readable");
        this.emit("data", data);
      }
    }
    class FakeTty extends EventEmitter {
      isTTY = true;
      columns = 100;
      frames: string[] = [];
      write(chunk: unknown, callback?: () => void) {
        this.frames.push(String(chunk));
        callback?.();
        return true;
      }
    }
    const until = async (check: () => boolean) => {
      for (const deadline = Date.now() + 8000; !check(); await new Promise((r) => setImmediate(r))) if (Date.now() > deadline) throw new Error("never observed");
    };
    const stdout = new FakeTty();
    const stdin = new FakeStdin();
    let previewed = false;
    const run = vi.fn(async () => ({ code: 0, lines: [] }));
    const actions: TuiActions = { ...bindActions(env), preview: async () => ((previewed = true), { code: 0, lines: [] }), run };
    const instance = inkRender(<ConfigApp actions={actions} />, { stdout: stdout as never, stdin: stdin as never, stderr: new FakeTty() as never, debug: false, interactive: true, maxFps: 1, exitOnCtrlC: false, patchConsole: false });
    try {
      const written = (text: string) => stdout.frames.some((frame) => squash(frame).includes(squash(text)));
      await until(() => written("> claude-code"));
      stdin.write(ENTER);
      await until(() => written("> install"));
      stdin.write(ENTER);
      await until(() => previewed);
      expect(written("Press y to run it")).toBe(false);
      stdin.write("y");
      await until(() => written("Press y to run it"));
      await until(() => written("not on screen yet"));
      expect(run).not.toHaveBeenCalled();
      stdin.write("y");
      await until(() => run.mock.calls.length > 0);
      await new Promise((r) => setTimeout(r, 100));
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      instance.unmount();
    }
  });

  it("8: saving a model never touches the launcher or PATH", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await seedBuilder("opus");
    const withLauncher: TuiEnv = { ...env, launcher: { env: { PATH: bin }, platform: process.platform } };
    const before = { homeFiles: await tree(home), binFiles: await tree(bin) };
    const app = open(bindActions(withLauncher));
    await selectCell(app, "factory-builder");
    app.stdin.write(ENTER);
    await app.frame(has("current: opus"));
    app.stdin.write("haiku");
    await app.frame(has("haiku_"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to save it"));
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    expect(await tree(bin)).toEqual(before.binFiles);
    expect(await tree(home)).toEqual(before.homeFiles);
    expect(await tree(root)).not.toContain("bin/factory");
  });
});

describe("follow-ups of later reviews", () => {
  it("the roles view shows project names and paths with control characters escaped", async () => {
    const example = await readFile("examples/project.json", "utf8");
    const configPath = join(root, "project.json");
    await writeFile(configPath, example);
    await writeFile(join(root, "projects.json"), JSON.stringify({ projects: [{ name: "evil\u001B[2Jname\nrow", repoPath: root, configPath }] }));
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    await app.frame(has("Subagent models"));
    app.stdin.write("p");
    const frame = await app.frame(hasWrapped("Projectevil"));
    expect(frame).not.toContain("\u001B");
    expect(squash(frame)).toContain(squash("evil\\x1b[2Jname\\nrow"));
  });

  it("a long path never pushes the Projects screen past the terminal height", async () => {
    const example = await readFile("examples/project.json", "utf8");
    const configPath = join(root, "project.json");
    await writeFile(configPath, example);
    await writeFile(join(root, "projects.json"), JSON.stringify({ projects: [{ name: "long", repoPath: `${root}/${"x".repeat(900)}`, configPath }] }));
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    const frame = await app.frame(has("Up/Down or j/k pick a project"));
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    expect(frame).toMatch(/… \d+ more lines/);
  });

  it("without git installed the Checkpoint screen says git is missing, not that the folder is no repository", async () => {
    const empty = join(root, "empty-path");
    await mkdir(empty);
    vi.stubEnv("PATH", empty);
    vi.stubEnv("Path", empty);
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    const frame = await app.frame(hasWrapped("git is not installed"));
    expect(frame).not.toContain("Not inside a git repository");
    expect(frame).toContain("Switch off globally");
    expect(frame).not.toContain("for this repository");
  });

  it("outside a repository, with git installed, still says it is not a repository", async () => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    const frame = await app.frame(has("Not inside a git repository"));
    expect(frame).not.toContain("git is not installed");
  });
});
