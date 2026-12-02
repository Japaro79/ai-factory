import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { checkCommand } from "../../src/checkpoint/cli.ts";
import { CheckStore } from "../../src/checkpoint/store.ts";
import { Backups } from "../../src/harness/backups.ts";
import { ConfigApp } from "../../src/tui/ConfigApp.tsx";
import { checkChoices, loadCheckpoint, previewCheckpoint, saveCheckpoint } from "../../src/tui/checkpointState.ts";
import { initialModel, reduce, type Model } from "../../src/tui/navigation.ts";
import { bindActions, loadProjectDetails, type TuiActions, type TuiEnv } from "../../src/tui/state.ts";

const DOWN = "\u001B[B";
const ENTER = "\r";

let root: string;
let repo: string;
let registry: ProjectRegistry;
let env: TuiEnv;
const checkFile = () => join(root, "check.json");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function makeRepo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  return dir;
}
const repoFile = (dir: string, settings: string) => join(new CheckStore(dir, settings).dir, "mode");
const read = (path: string) => readFile(path, "utf8").catch(() => undefined);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-tui-checkpoint-"));
  // Never the real home: every write of these tests goes under the temp folder.
  expect(resolve(root)).not.toBe(resolve(homedir()));
  repo = await makeRepo("repo");
  env = {
    home: join(root, "home"),
    backups: new Backups(join(root, "backups")),
    planOptions: { factoryHome: join(root, "factory"), personalFile: join(root, "personal.md"), settingsFile: join(root, "harness.json") },
    factoryHome: join(root, "factory"),
    notesFile: join(root, "notes.db"),
    nodeVersion: "v22.13.0",
    hasCommand: async () => false,
    projects: (registry = new ProjectRegistry(join(root, "projects.json"))),
    checkSettings: checkFile(),
    cwd: repo,
  };
});
afterEach(async () => {
  cleanup();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function tree(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else files.push(`${relative(dir, full).replace(/\\/g, "/")}:${await readFile(full, "utf8").then((t) => t.length)}`);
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
const has = (text: string) => (frame: string) => frame.includes(text);
/** No whitespace at all: a long path wrapped anywhere (even inside it) still matches, whatever the temp folder length. */
const squash = (text: string) => text.replace(/\s+/g, "");
const hasWrapped = (text: string) => (frame: string) => squash(frame).includes(squash(text));
const showsText = (frame: string, text: string) => expect(squash(frame)).toContain(squash(text));

function open(actions: TuiActions = bindActions(env)) {
  const app = render(<ConfigApp actions={actions} />);
  const frame = (check: (frame: string) => boolean) => frameWhere(app.lastFrame, check);
  return { ...app, frame };
}

/** Opens the Checkpoint screen and moves to the choice at `row` (0 global on, 1 global off, 2 repository on, 3 repository off). */
async function selectChoice(app: ReturnType<typeof open>, row: number) {
  await app.frame(has("> claude-code"));
  app.stdin.write("3");
  await app.frame(has("Switch on globally"));
  for (let i = 0; i < row; i++) {
    app.stdin.write(DOWN);
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe("Checkpoint state", () => {
  it("shows the effective mode, its source and both values, an explicit off winning over an on", async () => {
    expect((await loadCheckpoint(env)).mode).toEqual({ on: true, decidedBy: "default" });
    const cases: [string | undefined, string | undefined, boolean, string][] = [
      ["on", undefined, true, "global"],
      [undefined, "on", true, "repo"],
      ["off", "on", false, "global"],
      ["on", "off", false, "repo"],
      ["off", "off", false, "repo"],
    ];
    for (const [global, repoValue, on, decidedBy] of cases) {
      await rm(checkFile(), { force: true });
      if (global) await writeFile(checkFile(), JSON.stringify({ mode: global, keep: 1 }));
      const store = new CheckStore(repo, checkFile());
      await rm(store.dir, { recursive: true, force: true });
      if (repoValue) await store.setMode(repoValue as "on" | "off", "repo");
      const status = await loadCheckpoint(env);
      expect([status.global, status.repo, status.mode.on, status.mode.decidedBy]).toEqual([global, repoValue, on, decidedBy]);
      expect(status.repoFile).toBe(repoFile(repo, checkFile()));
      // The same answer as `factory check mode status`.
      const cli = await checkCommand({ action: "mode", arg: "status", cwd: repo }, { settings: checkFile() });
      expect(cli.output).toBe(`Checkpoint: ${on ? "on" : "off"} (decided by ${decidedBy})`);
    }
  });

  it("offers only the global switch outside a repository, and reads the same global file", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    await writeFile(checkFile(), JSON.stringify({ mode: "off" }));
    const status = await loadCheckpoint({ ...env, cwd: plain });
    expect(status).toEqual({ mode: { on: false, decidedBy: "global" }, global: "off", globalFile: checkFile() });
    expect(checkChoices(status)).toEqual([
      { scope: "global", mode: "on" },
      { scope: "global", mode: "off" },
    ]);
    await expect(previewCheckpoint({ ...env, cwd: plain }, { scope: "repo", mode: "on" })).rejects.toThrow("only the global switch is available");
    const saved = await saveCheckpoint({ ...env, cwd: plain }, { scope: "global", mode: "on" });
    expect(saved.code).toBe(0);
    expect(JSON.parse((await read(checkFile()))!)).toEqual({ mode: "on" });
  });

  it("decides inside a repository as the CLI does: a bare repository and the .git folder count", async () => {
    const bare = join(root, "bare.git");
    await mkdir(bare);
    git(bare, "init", "-q", "--bare");
    await new CheckStore(bare, checkFile()).setMode("off", "repo");
    const dotGit = join(repo, ".git");
    await new CheckStore(dotGit, checkFile()).setMode("off", "repo");
    for (const cwd of [bare, dotGit]) {
      const status = await loadCheckpoint({ ...env, cwd });
      expect(status.mode).toEqual({ on: false, decidedBy: "repo" });
      expect(status.repo).toBe("off");
      expect(checkChoices(status)).toHaveLength(4);
      expect((await checkCommand({ action: "mode", arg: "status", cwd }, { settings: checkFile() })).output).toBe("Checkpoint: off (decided by repo)");
      expect((await previewCheckpoint({ ...env, cwd }, { scope: "global", mode: "on" })).after).toEqual({ on: false, decidedBy: "repo" });
    }
    // The repository switch writes what  writes there.
    const other = join(root, "other.git");
    await mkdir(other);
    git(other, "init", "-q", "--bare");
    await checkCommand({ action: "mode", arg: "on", cwd: bare, scope: "repo" }, { settings: checkFile() });
    await saveCheckpoint({ ...env, cwd: other }, { scope: "repo", mode: "on" });
    expect(await read(repoFile(other, checkFile()))).toBe(await read(repoFile(bare, checkFile())));
    // Outside any repository nothing changes: only the global switch.
    const plain = join(root, "plain-dir");
    await mkdir(plain);
    expect(checkChoices(await loadCheckpoint({ ...env, cwd: plain }))).toHaveLength(2);
  });

  it("says a malformed or unreadable check.json is one, before it is overwritten, and still writes what the command writes", async () => {
    await writeFile(checkFile(), "{ not json SECRET123");
    const status = await loadCheckpoint(env);
    expect(status.globalProblem).toBe(`${checkFile()} is not valid JSON; saving replaces it (a backup is taken first).`);
    const preview = await previewCheckpoint(env, { scope: "global", mode: "off" });
    expect(preview.outcome.lines.map((l) => l.text).join(" ")).toContain("is not valid JSON; saving replaces it");
    expect(JSON.stringify(preview)).not.toContain("SECRET123");
    const cliRepo = await makeRepo("cli-bad");
    const cliSettings = join(root, "cli-bad.json");
    await writeFile(cliSettings, "{ not json SECRET123");
    await checkCommand({ action: "mode", arg: "off", cwd: cliRepo }, { settings: cliSettings });
    await saveCheckpoint(env, { scope: "global", mode: "off" });
    expect(await read(checkFile())).toBe(await read(cliSettings));
    expect((await loadCheckpoint(env)).globalProblem).toBeUndefined();
    await rm(checkFile());
    await mkdir(checkFile());
    expect((await loadCheckpoint(env)).globalProblem).toMatch(/cannot be read \(EISDIR\)/);
  });

  it("shows the backup id when the write fails after the snapshot", async () => {
    const store = new CheckStore(repo, checkFile());
    await writeFile(store.dir, "a file where the folder should be");
    const out = await saveCheckpoint(env, { scope: "repo", mode: "off" });
    expect(out.code).toBe(1);
    const id = out.lines[0]!.text.match(/backup (\S+) \(undo: factory setup restore \S+\)/)?.[1];
    expect(id).toBeDefined();
    expect(out.lines.at(-1)!.error).toBe(true);
    expect(await read(store.dir)).toBe("a file where the folder should be");
    // The blocking file is ours alone to remove: on POSIX, removing a path under a plain file fails with ENOTDIR (Windows
    // says ENOENT), so the backup is restored once nothing is in the way. The backup knows the switch file did not exist.
    await rm(store.dir);
    await env.backups.restore(id!);
    expect(await read(repoFile(repo, checkFile()))).toBeUndefined();
  });

  it("writes the very bytes `factory check mode on|off --scope` writes, keeping other keys of check.json", async () => {
    for (const scope of ["global", "repo"] as const) {
      for (const mode of ["on", "off"] as const) {
        const cliRepo = await makeRepo(`cli-${scope}-${mode}`);
        const uiRepo = await makeRepo(`ui-${scope}-${mode}`);
        const cliSettings = join(root, `cli-${scope}-${mode}.json`);
        const uiSettings = join(root, `ui-${scope}-${mode}.json`);
        for (const file of [cliSettings, uiSettings]) await writeFile(file, '{"keep":{"a":1},"mode":"on"}\n');
        await checkCommand({ action: "mode", arg: mode, cwd: cliRepo, scope }, { settings: cliSettings });
        await saveCheckpoint({ ...env, cwd: uiRepo, checkSettings: uiSettings }, { scope, mode });
        expect(await read(uiSettings)).toBe(await read(cliSettings));
        if (scope === "global") expect(await read(uiSettings)).toBe(`${JSON.stringify({ keep: { a: 1 }, mode }, null, 2)}
`);
        expect(await read(repoFile(uiRepo, uiSettings))).toBe(await read(repoFile(cliRepo, cliSettings)));
        if (scope === "repo") expect(await read(repoFile(uiRepo, uiSettings))).toBe(`${mode}\n`);
      }
    }
  });

  it("takes a backup of the file first, and factory setup restore's Backups puts it back (or removes the new file)", async () => {
    await writeFile(checkFile(), '{"mode":"on"}\n');
    const globalOut = await saveCheckpoint(env, { scope: "global", mode: "off" });
    const globalId = globalOut.lines[0]!.text.match(/backup (\S+) \(undo: factory setup restore \1\)/)?.[1];
    expect(globalId).toBeDefined();
    expect(globalOut.lines[1]!.text).toBe("Checkpoint: off (decided by global)");
    expect(JSON.parse((await read(checkFile()))!)).toEqual({ mode: "off" });
    await env.backups.restore(globalId!);
    expect(await read(checkFile())).toBe('{"mode":"on"}\n');

    const file = repoFile(repo, checkFile());
    expect(await read(file)).toBeUndefined();
    const repoOut = await saveCheckpoint(env, { scope: "repo", mode: "off" });
    const repoId = repoOut.lines[0]!.text.match(/backup (\S+) \(undo/)?.[1];
    expect(await read(file)).toBe("off\n");
    await env.backups.restore(repoId!);
    expect(await read(file)).toBeUndefined();
  });

  it("previews the effective mode after the switch, without writing anything", async () => {
    await writeFile(checkFile(), '{"mode":"off"}\n');
    const before = await tree(root);
    const preview = await previewCheckpoint(env, { scope: "repo", mode: "on" });
    expect(preview).toMatchObject({ changed: true, file: repoFile(repo, checkFile()), after: { on: false, decidedBy: "global" } });
    expect(preview.outcome.lines.map((l) => l.text)).toEqual([
      "factory check mode on --scope repo: unset -> on",
      "After: Checkpoint: off (decided by global)",
    ]);
    expect(await tree(root)).toEqual(before);
    const same = await previewCheckpoint(env, { scope: "global", mode: "off" });
    expect(same.changed).toBe(false);
    expect(same.outcome.lines.at(-1)!.text).toBe("Nothing to change: the global switch is already off.");
  });

  it("keeps the selection inside the list when a reload shortens it", () => {
    const status = { mode: { on: true, decidedBy: "default" as const }, globalFile: "g" };
    const model: Model = { ...initialModel, screen: "checkpoint", checkRow: 3 };
    expect(reduce(model, { type: "checkpointLoaded", checkpoint: { value: status } }).model.checkRow).toBe(1);
    expect(reduce(model, { type: "checkpointLoaded", checkpoint: { error: "x" } }).model.checkRow).toBe(0);
    const projects = { registry: "r", projects: [{ name: "a", configPath: "c" }] };
    expect(reduce({ ...model, projectRow: 5 }, { type: "projectsLoaded", projects: { value: projects } }).model.projectRow).toBe(0);
  });
});

describe("factory config Checkpoint screen", () => {
  it("shows the mode, its source and the global and repository values, read-only", async () => {
    await writeFile(checkFile(), '{"mode":"on"}\n');
    await new CheckStore(repo, checkFile()).setMode("off", "repo");
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    const frame = await app.frame(has("Switch off for this repository"));
    expect(frame).toMatch(/\[3 Checkpoint\]/);
    expect(frame).toContain("Checkpoint: off (decided by repo)");
    expect(frame).toMatch(/Global:\s+on/);
    expect(frame).toMatch(/Repository:\s+off/);
    showsText(frame, `(${checkFile()})`);
    showsText(frame, `(${repoFile(repo, checkFile())})`);
    expect(frame).not.toContain("coming soon");
  });

  it("outside a repository says so and offers only the global switch", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    const app = open(bindActions({ ...env, cwd: plain }));
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    const frame = await app.frame(has("Not inside a git repository"));
    expect(frame).toContain("Switch off globally");
    expect(frame).not.toContain("for this repository");
  });

  it("switches off for the repository after a preview and a plain y, writing what the command writes", async () => {
    const app = open();
    await selectChoice(app, 3);
    await app.frame(has("> Switch off for this repository"));
    app.stdin.write(ENTER);
    const preview = await app.frame(has("Press y to switch it"));
    expect(preview).toContain("factory check mode off --scope repo: unset -> off");
    expect(preview).toContain("A backup is taken first; undo with factory setup restore <id>.");
    showsText(preview, `File: ${repoFile(repo, checkFile())}`);
    expect(await read(repoFile(repo, checkFile()))).toBeUndefined();
    app.stdin.write("y");
    const result = await app.frame(hasWrapped("(undo: factory setup restore"));
    expect(result).toContain("Checkpoint: off (decided by repo)");
    expect(await read(repoFile(repo, checkFile()))).toBe("off\n");
    expect((await checkCommand({ action: "mode", arg: "status", cwd: repo }, { settings: checkFile() })).output).toBe("Checkpoint: off (decided by repo)");
    app.stdin.write("x");
    await app.frame(has("Checkpoint: off (decided by repo)"));
    expect(await readdir(join(root, "backups"))).toHaveLength(1);
  });

  it("writes nothing on cancel, Esc, any other key or an unchanged value", async () => {
    await writeFile(checkFile(), '{"mode":"on"}\n');
    const before = await tree(root);
    for (const cancel of ["n", "\u001B", DOWN, "x"]) {
      const app = open();
      await selectChoice(app, 1);
      app.stdin.write(ENTER);
      await app.frame(has("Press y to switch it"));
      app.stdin.write(cancel);
      await app.frame(has("Cancelled; nothing changed."));
      cleanup();
    }
    const app = open();
    await selectChoice(app, 0);
    app.stdin.write(ENTER);
    const same = await app.frame(has("Nothing to switch"));
    expect(same).not.toContain("Press y");
    app.stdin.write("y");
    await app.frame(has("Cancelled; nothing changed."));
    expect(await tree(root)).toEqual(before);
    expect(await readdir(join(root, "backups")).catch(() => [])).toEqual([]);
  });

  it("takes Ctrl+Y, Alt+Y and ESC y for a cancel, and a plain y once the prompt is painted for the switch", async () => {
    for (const modified of ["\u0019", "\u001By"]) {
      const actions = bindActions(env);
      const save = vi.spyOn(actions, "saveCheckpoint");
      const app = open(actions);
      await selectChoice(app, 1);
      app.stdin.write(ENTER);
      await app.frame(has("Press y to switch it"));
      app.stdin.write(modified);
      await app.frame(has("Cancelled; nothing changed."));
      await new Promise((r) => setTimeout(r, 100));
      expect(save).not.toHaveBeenCalled();
      cleanup();
    }
    expect(await read(checkFile())).toBeUndefined();
  });

  it("acts on each key of one chunk in order: four Downs stop at the last switch, and a Down then y confirms nothing", async () => {
    const actions = bindActions(env);
    const save = vi.spyOn(actions, "saveCheckpoint");
    const app = open(actions);
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    await app.frame(has("Switch on globally"));
    app.stdin.write(`${DOWN}${DOWN}${DOWN}${DOWN}`);
    await app.frame(has("> Switch off for this repository"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to switch it"));
    app.stdin.write(`${DOWN}y`);
    const frame = await app.frame(has("Cancelled; nothing changed."));
    await new Promise((r) => setTimeout(r, 100));
    expect(save).not.toHaveBeenCalled();
    expect(frame).not.toContain("Switched");
    expect(await read(repoFile(repo, checkFile()))).toBeUndefined();
    expect(await read(checkFile())).toBeUndefined();
  });

  it("never switches on a y that arrives before the preview prompt was painted", async () => {
    const actions = bindActions(env);
    const original = actions.saveCheckpoint;
    const app = open(actions);
    const prompts: boolean[] = [];
    vi.spyOn(actions, "saveCheckpoint").mockImplementation((...args) => {
      prompts.push(app.frames.some((frame) => frame.includes("Press y to switch it")));
      return original(...args);
    });
    await selectChoice(app, 1);
    app.stdin.write(ENTER);
    // A y on every turn of the event loop, until the one that switches.
    const deadline = Date.now() + 5000;
    while (!prompts.length && Date.now() < deadline) {
      app.stdin.write("y");
      await new Promise((r) => setImmediate(r));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(prompts).toEqual([true]);
  });

  it("two y presses in the same turn of the event loop switch once", async () => {
    const actions = bindActions(env);
    const save = vi.spyOn(actions, "saveCheckpoint");
    const app = open(actions);
    await selectChoice(app, 1);
    app.stdin.write(ENTER);
    await app.frame(has("Press y to switch it"));
    app.stdin.write("y");
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    await new Promise((r) => setTimeout(r, 100));
    expect(save).toHaveBeenCalledTimes(1);
    expect(await readdir(join(root, "backups"))).toHaveLength(1);
  });

  it("a second y in the same chunk switches once", async () => {
    const actions = bindActions(env);
    const save = vi.spyOn(actions, "saveCheckpoint");
    const app = open(actions);
    await selectChoice(app, 1);
    app.stdin.write(ENTER);
    await app.frame(has("Press y to switch it"));
    app.stdin.write(`y${DOWN}y`);
    await app.frame(hasWrapped("(undo: factory setup restore"));
    await new Promise((r) => setTimeout(r, 100));
    expect(save).toHaveBeenCalledTimes(1);
    expect(await readdir(join(root, "backups"))).toHaveLength(1);
  });

  it("shows a failed read as a message, and a failed preview as a result", async () => {
    const app = open({ ...bindActions(env), loadCheckpoint: async () => ({ error: "check.json is gone" }) });
    await app.frame(has("> claude-code"));
    app.stdin.write("3");
    await app.frame(has("Could not read the Checkpoint status: check.json is gone"));
    cleanup();

    const failing = { ...bindActions(env), previewCheckpoint: async () => Promise.reject(new Error("git is gone")) };
    const second = open(failing);
    await selectChoice(second, 0);
    second.stdin.write(ENTER);
    await second.frame(has("Not switched (exit 1)"));
    await second.frame(has("git is gone"));
  });

  it("keeps every file of these flows under the temp folder", async () => {
    const app = open();
    await selectChoice(app, 3);
    app.stdin.write(ENTER);
    await app.frame(has("Press y to switch it"));
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    const status = await loadCheckpoint(env);
    for (const file of [status.globalFile, status.repoFile!]) expect(relative(root, file).startsWith("..")).toBe(false);
  });
});

describe("factory config Projects screen", () => {
  const example = async () => JSON.parse(await readFile("examples/project.json", "utf8"));
  async function register(name: string, mutate?: (config: Record<string, any>) => void): Promise<string> {
    const dir = join(root, name);
    await mkdir(join(dir, ".factory"), { recursive: true });
    const config = await example();
    mutate?.(config);
    const configPath = join(dir, ".factory", "project.json");
    await writeFile(configPath, JSON.stringify(config));
    await registry.add({ repoPath: dir, configPath });
    return configPath;
  }

  it("offers `factory init --force` only for the config file init writes, not for one registered with --config", async () => {
    const own = await register("alpha");
    const external = join(root, "ext.json");
    await writeFile(external, JSON.stringify(await example()));
    const extRepo = join(root, "beta");
    await mkdir(join(extRepo, ".factory"), { recursive: true });
    // `factory add --repo beta --config ext.json` writes beta/.factory/project.json too, but the registry points at ext.json.
    await writeFile(join(extRepo, ".factory", "project.json"), "{}");
    await registry.add({ repoPath: extRepo, configPath: external });
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    let frame = await app.frame(has("> alpha"));
    showsText(frame, `edit ${own} by hand, or rewrite it with: factory init --repo <repo> --force`);
    app.stdin.write("j");
    frame = await app.frame(has("> beta"));
    showsText(frame, `To change it, edit ${external} by hand.`);
    expect(frame).not.toContain("factory init");
  });

  it("compares the init config path per platform: separators always, case on Windows", async () => {
    const dir = join(root, "gamma");
    const init = join(dir, ".factory", "project.json");
    const entry = (configPath: string) => ({ name: "g", repoPath: dir, configPath, addedAt: "" });
    const rewritable = async (configPath: string) => (await loadProjectDetails({ ...env, projects: { list: async () => [entry(configPath)] } }))[0]!.rewritable;
    expect(await rewritable(init)).toBe(true);
    expect(await rewritable(init.replace(/\\/g, "/"))).toBe(true);
    expect(await rewritable(join(dir, ".factory", "other.json"))).toBe(false);
    expect(await rewritable(join(root, "ext.json"))).toBe(false);
    expect(await rewritable(init.toUpperCase())).toBe(process.platform === "win32");
  });

  it("reports a registry that is JSON null by kind", async () => {
    const file = join(root, "projects.json");
    await writeFile(file, "null");
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    const frame = await app.frame(has("Could not read the registered projects"));
    showsText(frame, `${file} is not a valid registry.`);
    expect(frame).not.toMatch(/Cannot read properties/);
  });

  it("shows a project name or path with control characters escaped on one line", async () => {
    const list = async () => [{ name: "evil\nname\u001B[31m", repoPath: "r\u0007", configPath: join(root, "none\nx.json"), addedAt: "" }];
    const app = open(bindActions({ ...env, projects: { list } }));
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    const frame = await app.frame(has("> evil"));
    expect(frame).toContain("> evil\\nname\\x1b[31m  (config problem)");
    expect(frame).toContain("Repository: r\\x07");
    expect(squash(frame)).toContain(squash("Project evil\\nname\\x1b[31m ("));
    expect(squash(frame)).toContain(squash("none\\nx.json"));
    expect(frame).not.toContain("\u001B[31m");
    expect(frame).not.toContain("\u0007");
  });

  it("lists the registered projects and the config of the selected one, read-only, with its file and the command that changes it", async () => {
    const first = await register("alpha");
    const second = await register("beta", (c) => (c.reviewers.code = { provider: "codex", model: "gpt-5.5", allowUnconfinedReads: true }));
    const before = [await read(first), await read(second), await read(join(root, "projects.json"))];
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    let frame = await app.frame(has("> alpha"));
    expect(frame).toMatch(/\[4 Projects\]/);
    expect(frame).toContain("  beta");
    showsText(frame, `Projects (${join(root, "projects.json")}), read-only`);
    showsText(frame, `Config file: ${first}`);
    expect(frame).toMatch(/target: .+ \(main\), stack /);
    expect(frame).toMatch(/specWriter\s+claude/);
    showsText(frame, `edit ${first} by hand, or rewrite it with: factory init --repo <repo> --force`);
    app.stdin.write("j");
    frame = await app.frame(has("> beta"));
    showsText(frame, `Config file: ${second}`);
    // The details are cut to the terminal height in wrapped rows (a temp path of any length wraps); d scrolls them.
    for (let i = 0; i < 20 && !/reviewers\.code\s+codex/.test(frame); i++) {
      app.stdin.write("d");
      await new Promise((r) => setTimeout(r, 40));
      frame = app.lastFrame() ?? "";
    }
    expect(frame).toMatch(/reviewers\.code\s+codex\s+gpt-5\.5/);
    expect(frame).not.toContain("coming soon");
    expect([await read(first), await read(second), await read(join(root, "projects.json"))]).toEqual(before);
  });

  it("one project whose config cannot be loaded does not hide the others, and no file text reaches the screen", async () => {
    await register("alpha");
    const brokenDir = join(root, "broken");
    await mkdir(brokenDir);
    const brokenPath = join(brokenDir, "project.json");
    await writeFile(brokenPath, '{"token": sk-live-SECRET123, oops}');
    await registry.add({ repoPath: brokenDir, configPath: brokenPath });
    const invalidDir = join(root, "invalid");
    await mkdir(invalidDir);
    const invalidPath = join(invalidDir, "project.json");
    await writeFile(invalidPath, '{"target": {"repoPath": "sk-live-SECRET123"}}');
    await registry.add({ repoPath: invalidDir, configPath: invalidPath });
    await register("omega");

    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    let frame = await app.frame(has("> alpha"));
    expect(frame).toContain("  broken  (config problem)");
    expect(frame).toContain("  invalid  (config problem)");
    expect(frame).toContain("  omega");
    app.stdin.write("j");
    frame = await app.frame(has("> broken"));
    expect(squash(frame)).toContain(squash("the config is not valid JSON."));
    app.stdin.write("j");
    frame = await app.frame(has("> invalid"));
    expect(squash(frame)).toContain(squash("the config is not a valid config."));
    app.stdin.write("j");
    frame = await app.frame(has("> omega"));
    expect(frame).toMatch(/specWriter\s+claude/);
    expect(squash(frame)).not.toContain("SECRET123");
    expect(squash(frame)).not.toContain("oops");
  });

  it("reports an unreadable or invalid registry by kind, never echoing its content", async () => {
    const file = join(root, "projects.json");
    await writeFile(file, '{"projects": [ sk-live-SECRET123');
    let app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    let frame = await app.frame(has("Could not read the registered projects"));
    expect(squash(frame)).toContain(squash(`${file} is not valid JSON.`));
    expect(squash(frame)).not.toContain("SECRET123");
    cleanup();

    await writeFile(file, '{"projects": "sk-live-SECRET123"}');
    app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    frame = await app.frame(has("Could not read the registered projects"));
    expect(squash(frame)).toContain(squash(`${file} is not a valid registry.`));
    expect(squash(frame)).not.toContain("SECRET123");
    cleanup();

    await rm(file, { force: true });
    await mkdir(file);
    app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    frame = await app.frame(has("Could not read the registered projects"));
    expect(squash(frame)).toContain(squash(`${file} cannot be read (`));
  });

  it("says so when nothing is registered, and shows a rejected load as a message", async () => {
    let app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    await app.frame(has("No registered projects. Register one with: factory add --repo <path>"));
    cleanup();
    app = open({ ...bindActions(env), loadProjects: () => Promise.reject(new Error("registry exploded")) });
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    await app.frame(has("Could not read the registered projects: registry exploded"));
  });

  it("scrolls a long list around the selection and keeps the hints on screen", async () => {
    for (let i = 0; i < 30; i++) await register(`proj-${String(i).padStart(2, "0")}`);
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("4");
    await app.frame(has("> proj-00"));
    for (let i = 0; i < 25; i++) {
      app.stdin.write("j");
      await new Promise((r) => setTimeout(r, 15));
    }
    const frame = await app.frame(has("> proj-25"));
    expect(frame).not.toContain("proj-00");
    expect(frame).toMatch(/Projects \d+-\d+ of 30\./);
    expect(frame).toContain("Up/Down or j/k pick a project");
  });
});
