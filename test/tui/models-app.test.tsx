import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { Backups } from "../../src/harness/backups.ts";
import { ConfigApp } from "../../src/tui/ConfigApp.tsx";
import { bindActions, runAgentAction, type TuiActions, type TuiEnv } from "../../src/tui/state.ts";

const DOWN = "\u001B[B";
const RIGHT = "\u001B[C";
const ENTER = "\r";
const ESC = "\u001B";

let root: string;
let home: string;
let env: TuiEnv;
let registry: ProjectRegistry;
const settingsFile = () => join(root, "harness.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-tui-models-app-"));
  home = join(root, "home");
  await mkdir(home);
  // Never the real home: every write of these tests goes under the temp folder.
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
  };
});
afterEach(async () => {
  cleanup();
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
const has = (text: string) => (frame: string) => frame.includes(text);
/** The frame with the terminal's line wrapping undone, for text the 100-column test terminal wraps. */
const unwrapped = (frame: string) => frame.replace(/[ \t]*\n[ \t]*/g, " ");
/** No whitespace at all: a long path wrapped anywhere (even inside it) still matches, whatever the temp folder length. */
const squash = (text: string) => text.replace(/\s+/g, "");
/** Like `has`, but whitespace-blind, so a wrap inside the text still matches. */
const hasWrapped = (text: string) => (frame: string) => squash(frame).includes(squash(text));
const showsText = (frame: string, text: string) => expect(squash(frame)).toContain(squash(text));

function open(actions: TuiActions = bindActions(env)) {
  const app = render(<ConfigApp actions={actions} />);
  const frame = (check: (frame: string) => boolean) => frameWhere(app.lastFrame, check);
  return { ...app, frame };
}

const SEEDED = { style: "neutral", agents: { "factory-builder": { "claude-code": "opus" } }, custom: { keep: true } };
const seed = () => writeFile(settingsFile(), `${JSON.stringify(SEEDED, null, 2)}\n`);

/** Opens the Models screen and selects one subagent's cell for an agent column (0 claude-code, 1 opencode, 2 antigravity). */
async function selectCell(app: ReturnType<typeof open>, subagent: string, column: number) {
  await app.frame(has("> claude-code"));
  app.stdin.write("2");
  await app.frame(has("Subagent models"));
  for (let i = 0; i < 20 && !(app.lastFrame() ?? "").includes(`> ${subagent} `); i++) {
    app.stdin.write(DOWN);
    await new Promise((r) => setTimeout(r, 30));
  }
  await app.frame(has(`> ${subagent} `));
  for (let i = 0; i < column; i++) app.stdin.write(RIGHT);
}

describe("factory config Models screen", () => {
  it("lists every subagent with its model per agent, or default", async () => {
    await seed();
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    const frame = await app.frame(has("factory-builder"));
    expect(frame).toMatch(/\[2 Models\]/);
    showsText(frame, `Subagent models (${settingsFile()})`);
    expect(frame).toMatch(/claude-code\s+opencode\s+antigravity/);
    expect(frame).toMatch(/factory-builder\s+opus\s+default\s+default/);
    expect(frame).toMatch(/factory-explorer\s+default\s+default\s+default/);
    expect(frame).not.toContain("coming soon");
  });

  it("sets a model with the inline editor and saves it on y, the same harness.json as the hand edit", async () => {
    await seed();
    const app = open();
    await selectCell(app, "factory-explorer", 1);
    await app.frame(has("[default]"));
    app.stdin.write(ENTER);
    await app.frame(has("Model for factory-explorer on opencode"));
    app.stdin.write("x");
    app.stdin.write("/");
    app.stdin.write("y");
    await app.frame(has("x/y_"));
    app.stdin.write(ENTER);
    const preview = unwrapped(await app.frame(has("Press y to save it")));
    expect(preview).toContain("factory-explorer on opencode: default -> x/y");
    showsText(preview, `File: ${settingsFile()}`);
    expect(preview).toContain("A backup is taken first; undo with factory setup restore <id>.");
    showsText(preview, `would store x/y in ${settingsFile()}`);
    app.stdin.write("y");
    const result = unwrapped(await app.frame(hasWrapped("(undo: factory setup restore")));
    expect(result).toContain("factory setup sync applies it to the installed agents");
    expect(result).toContain("s previews factory setup sync --agent opencode");

    const handEdit = structuredClone(SEEDED) as Record<string, any>;
    handEdit.agents["factory-explorer"] = { opencode: "x/y" };
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(handEdit);
    const id = result.match(/backup (\S+) \(undo/)?.[1];
    await env.backups.restore(id!);
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(SEEDED);

    // Back on the list, the table shows the new model.
    app.stdin.write("x");
    await app.frame((f) => /factory-explorer\s+default\s+x\/y\s+default/.test(f) || /factory-explorer\s+default\s+\[x\/y\]/.test(f));
  });

  it("cancels the preview on any key other than y, writing nothing", async () => {
    await seed();
    const before = await readFile(settingsFile(), "utf8");
    const app = open();
    await selectCell(app, "factory-builder", 0);
    await app.frame(has("[opus]"));
    app.stdin.write(ENTER);
    await app.frame(has("current: opus"));
    app.stdin.write("haiku");
    await app.frame(has("haiku_"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to save it"));
    app.stdin.write("n");
    const frame = await app.frame(has("Cancelled; nothing changed."));
    expect(frame).toContain("factory-builder");
    expect(await readFile(settingsFile(), "utf8")).toBe(before);
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("Esc in the editor goes back, writing nothing", async () => {
    await seed();
    const before = await readFile(settingsFile(), "utf8");
    const app = open();
    await selectCell(app, "factory-builder", 0);
    await app.frame(has("[opus]"));
    app.stdin.write(ENTER);
    await app.frame(has("current: opus"));
    app.stdin.write(ESC);
    await app.frame(has("Cancelled; nothing changed."));
    expect(await readFile(settingsFile(), "utf8")).toBe(before);
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("opens the editor with the current value selected, so typing replaces it instead of appending", async () => {
    await seed();
    const app = open();
    await selectCell(app, "factory-builder", 0);
    await app.frame(has("[opus]"));
    app.stdin.write(ENTER);
    const editor = await app.frame(has("current: opus"));
    expect(editor).toContain("Model for factory-builder on claude-code: [opus]");
    app.stdin.write("sonnet");
    await app.frame(has("Model for factory-builder on claude-code: sonnet_"));
    // After the first key, typing appends normally.
    app.stdin.write("-5");
    await app.frame(has("Model for factory-builder on claude-code: sonnet-5_"));
    app.stdin.write(ENTER);
    const preview = unwrapped(await app.frame(has("Press y to save it")));
    expect(preview).toContain("factory-builder on claude-code: opus -> sonnet-5 (nothing written)");
    showsText(preview, `would store sonnet-5 in ${settingsFile()}`);
    expect(preview).not.toContain("opussonnet");
  });

  it("clears a model with Backspace as the first key, removing the entry", async () => {
    await seed();
    const app = open();
    await selectCell(app, "factory-builder", 0);
    await app.frame(has("[opus]"));
    app.stdin.write(ENTER);
    await app.frame(has("current: opus"));
    app.stdin.write("\u007F");
    const cleared = await app.frame(has("Model for factory-builder on claude-code: _"));
    expect(cleared).toContain("current: opus");
    app.stdin.write(ENTER);
    const preview = unwrapped(await app.frame(has("Press y to save it")));
    expect(preview).toContain("factory-builder on claude-code: opus -> default");
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    const handEdit = structuredClone(SEEDED) as Record<string, any>;
    delete handEdit.agents;
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual(handEdit);
  });

  it("offers the sync preview after a save through the agent actions", async () => {
    await runAgentAction(env, "opencode", "install");
    await seed();
    const app = open();
    await selectCell(app, "factory-builder", 1);
    await app.frame(has("[default]"));
    app.stdin.write(ENTER);
    await app.frame(has("Model for factory-builder on opencode"));
    app.stdin.write("a/b");
    await app.frame(has("a/b_"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to save it"));
    app.stdin.write("y");
    await app.frame(hasWrapped("s previews factory setup sync --agent opencode"));
    const backups = await tree(join(root, "backups"));
    app.stdin.write("s");
    const frame = await app.frame(has("Press y to run it"));
    expect(frame).toMatch(/\[1 Agents\]/);
    expect(frame).toContain("Preview: factory setup sync --agent opencode --dry-run");
    expect(squash(frame)).toMatch(/opencode:wouldwrite.*opencode\.json/);
    // The sync preview wrote nothing.
    expect(await tree(join(root, "backups"))).toEqual(backups);
  });

  it("shows the AI per factory role of each registered project read-only, with the file and key to edit", async () => {
    const example = JSON.parse(await readFile("examples/project.json", "utf8"));
    example.reviewers.security = { provider: "codex", allowUnconfinedReads: true };
    const repo = join(root, "repo");
    await mkdir(join(repo, ".factory"), { recursive: true });
    const configPath = join(repo, ".factory", "project.json");
    await writeFile(configPath, JSON.stringify(example));
    await registry.add({ repoPath: repo, configPath });
    const before = await readFile(configPath, "utf8");

    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    await app.frame(has("Subagent models"));
    app.stdin.write("p");
    const frame = await app.frame(has("reviewers.security"));
    expect(frame).toContain("AI per factory role (read-only)");
    showsText(frame, `Project repo: ${configPath}`);
    expect(frame).toMatch(/specWriter\s+claude\s+claude-opus-5-5/);
    expect(frame).toMatch(/reviewers\.security\s+codex\s+codex default/);
    expect(frame).toMatch(/memory\.lessonWriter\s+claude\s+claude-sonnet-5-5/);
    expect(frame).toContain("No config writer exists yet: edit <role>.provider and <role>.model in that file.");
    // Enter and y do nothing here.
    app.stdin.write(ENTER);
    app.stdin.write("y");
    await new Promise((r) => setTimeout(r, 100));
    expect(await readFile(configPath, "utf8")).toBe(before);
    expect(await tree(join(root, "backups"))).toEqual([]);
    app.stdin.write("p");
    await app.frame(has("Subagent models"));
  });

  it("keeps a valid selection after the last model of a subagent the harness no longer ships is cleared", async () => {
    await writeFile(settingsFile(), JSON.stringify({ agents: { "old-helper": { "claude-code": "x" } } }));
    const app = open();
    await selectCell(app, "old-helper", 0);
    await app.frame(has("[x]"));
    app.stdin.write(ENTER);
    await app.frame(has("current: x"));
    app.stdin.write("\u007F");
    await app.frame(has("Model for old-helper on claude-code: _"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to save it"));
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    app.stdin.write("x");
    const frame = await app.frame((f) => f.includes("Subagent models") && !f.includes("old-helper"));
    expect(frame).toMatch(/^> /m);
    app.stdin.write(ENTER);
    await app.frame(has("Model for "));
  });

  it("does not throw on Enter when the table has no rows", async () => {
    await writeFile(settingsFile(), "{ // mine\n}");
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    await app.frame((f) => squash(f).includes("notvalidJSON"));
    app.stdin.write(ENTER);
    await new Promise((r) => setTimeout(r, 100));
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("Subagent models");
    expect(frame).not.toContain("Model for ");
  });

  it("says harness.json is not valid JSON or not an object instead of showing every model as default", async () => {
    for (const [text, problem] of [
      ["{ // mine\n}", "not valid JSON"],
      ["[1, 2]", "not a JSON object"],
    ] as const) {
      await writeFile(settingsFile(), text);
      const app = open();
      await app.frame(has("> claude-code"));
      app.stdin.write("2");
      const frame = await app.frame((f) => squash(f).includes(squash(problem)));
      showsText(frame, settingsFile());
      expect(frame).not.toContain("default");
      expect(frame).not.toContain("factory-builder");
      cleanup();
    }
  });

  describe("keys of one stdin chunk act on the state the key before left", () => {
    const toPreview = async (app: ReturnType<typeof open>, typed: string) => {
      await selectCell(app, "factory-builder", 0);
      await app.frame(has("[opus]"));
      app.stdin.write(ENTER);
      await app.frame(has("current: opus"));
      app.stdin.write(typed);
      await app.frame(has(`${typed}_`));
      app.stdin.write(ENTER);
      await app.frame(has("Press y to save it"));
    };

    it("a key that cancels the preview is not followed by a save in the same chunk", async () => {
      for (const cancel of ["\u007F", DOWN]) {
        await seed();
        const before = await readFile(settingsFile(), "utf8");
        const actions = bindActions(env);
        const save = vi.spyOn(actions, "saveModel");
        const app = open(actions);
        await toPreview(app, "haiku");
        app.stdin.write(`${cancel}y`);
        await app.frame(has("Cancelled; nothing changed."));
        await new Promise((r) => setTimeout(r, 100));
        expect(save).not.toHaveBeenCalled();
        expect(await readFile(settingsFile(), "utf8")).toBe(before);
        expect(await tree(join(root, "backups"))).toEqual([]);
        cleanup();
      }
    });

    it("a second y in the same chunk saves nothing more", async () => {
      await seed();
      const actions = bindActions(env);
      const save = vi.spyOn(actions, "saveModel");
      const app = open(actions);
      await toPreview(app, "haiku");
      app.stdin.write(`y${DOWN}y`);
      await app.frame(hasWrapped("(undo: factory setup restore"));
      await new Promise((r) => setTimeout(r, 100));
      expect(save).toHaveBeenCalledTimes(1);
      expect(await readdir(join(root, "backups"))).toHaveLength(1);
    });

    it("the editor applies a clear and the Enter after it from one chunk", async () => {
      await seed();
      const app = open();
      await selectCell(app, "factory-builder", 0);
      await app.frame(has("[opus]"));
      app.stdin.write(ENTER);
      await app.frame(has("current: opus"));
      app.stdin.write("\u007F\r");
      const cleared = unwrapped(await app.frame(has("Press y to save it")));
      expect(cleared).toContain("factory-builder on claude-code: opus -> default");
    });
  });

  it("shows a registered project's unreadable config by project, file and kind of problem, never by its contents", async () => {
    const example = JSON.parse(await readFile("examples/project.json", "utf8"));
    const configs: [string, string][] = [
      ["bad-json", '{"target": "leak-marker-json'],
      ["bad-env", JSON.stringify({ ...example, target: { ...example.target, readOnlyPaths: ["${LEAK_MARKER_UNSET}/leak-marker-value"] } })],
      ["bad-schema", JSON.stringify({ ...example, reviewers: { ...example.reviewers, security: { provider: "leak-marker-zod" } } })],
    ];
    const paths: string[] = [];
    for (const [name, text] of configs) {
      const repo = join(root, name);
      await mkdir(repo);
      const configPath = join(repo, "project.json");
      await writeFile(configPath, text);
      paths.push(configPath);
      await registry.add({ repoPath: repo, configPath });
    }
    const app = open();
    await app.frame(has("> claude-code"));
    app.stdin.write("2");
    await app.frame(has("Subagent models"));
    app.stdin.write("p");
    const frame = await app.frame(has("bad-schema"));
    expect(frame).not.toContain("leak-marker");
    const flat = squash(frame);
    expect(flat).toContain(squash(`Projectbad-json:${paths[0]}`));
    expect(flat).toContain("notvalidJSON");
    expect(flat).toContain("unsetvariableLEAK_MARKER_UNSET");
    expect(flat).toContain("notavalidconfig");
  });
  describe("a key acts on the selection the key before it left, and a y only on a painted prompt", () => {
    const openModels = async () => {
      const app = open();
      await app.frame(has("> claude-code"));
      app.stdin.write("2");
      await app.frame(has("> crossfire-a"));
      return app;
    };

    it("moves one row per Down of one chunk", async () => {
      const two = await openModels();
      two.stdin.write(`${DOWN}${DOWN}`);
      await two.frame(has("> crossfire-fixer"));
      cleanup();
      const three = await openModels();
      three.stdin.write(`${DOWN}${DOWN}${DOWN}`);
      await three.frame(has("> factory-builder"));
    });

    it("opens the editor of the row and the column the keys before the Enter selected", async () => {
      const row = await openModels();
      row.stdin.write(`${DOWN}${ENTER}`);
      await row.frame(has("Model for crossfire-b on claude-code"));
      cleanup();
      const column = await openModels();
      column.stdin.write(`${RIGHT}${ENTER}`);
      await column.frame(has("Model for crossfire-a on opencode"));
    });

    it("never saves on a y that arrives before the preview prompt was painted", async () => {
      await seed();
      const actions = bindActions(env);
      const original = actions.saveModel;
      const app = open(actions);
      const prompts: boolean[] = [];
      vi.spyOn(actions, "saveModel").mockImplementation((...args) => {
        prompts.push(app.frames.some((frame) => frame.includes("Press y to save it")));
        return original(...args);
      });
      await selectCell(app, "factory-builder", 0);
      await app.frame(has("[opus]"));
      app.stdin.write(ENTER);
      await app.frame(has("current: opus"));
      app.stdin.write("haiku");
      await app.frame(has("haiku_"));
      app.stdin.write(ENTER);
      // A y on every turn of the event loop, until the one that saves.
      const deadline = Date.now() + 5000;
      while (!prompts.length && Date.now() < deadline) {
        app.stdin.write("y");
        await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(prompts).toEqual([true]);
    });

    it("saves exactly once on a single y after the prompt is painted", async () => {
      await seed();
      const actions = bindActions(env);
      const save = vi.spyOn(actions, "saveModel");
      const app = open(actions);
      await selectCell(app, "factory-builder", 0);
      await app.frame(has("[opus]"));
      app.stdin.write(ENTER);
      await app.frame(has("current: opus"));
      app.stdin.write("haiku");
      await app.frame(has("haiku_"));
      app.stdin.write(ENTER);
      await app.frame(has("Press y to save it"));
      app.stdin.write("y");
      await app.frame(hasWrapped("(undo: factory setup restore"));
      await new Promise((r) => setTimeout(r, 100));
      expect(save).toHaveBeenCalledTimes(1);
      expect(await readdir(join(root, "backups"))).toHaveLength(1);
    });
  });
  describe("only an unmodified y saves a painted preview", () => {
    const typedPreview = async (app: ReturnType<typeof open>) => {
      await selectCell(app, "factory-builder", 0);
      await app.frame(has("[opus]"));
      app.stdin.write(ENTER);
      await app.frame(has("current: opus"));
      app.stdin.write("haiku");
      await app.frame(has("haiku_"));
      app.stdin.write(ENTER);
      await app.frame(has("Press y to save it"));
    };

    it("Ctrl+Y, Alt+Y and ESC y cancel it, and a fresh preview with a plain y saves once", async () => {
      await seed();
      const before = await readFile(settingsFile(), "utf8");
      const sends: [string, (stdin: { write: (data: string) => void }) => void][] = [
        ["Ctrl+Y", (stdin) => stdin.write("\u0019")],
        ["ESC y in one chunk", (stdin) => stdin.write("\u001By")],
        ["ESC then y in one tick", (stdin) => (stdin.write(ESC), stdin.write("y"))],
      ];
      for (const [name, send] of sends) {
        const actions = bindActions(env);
        const save = vi.spyOn(actions, "saveModel");
        const app = open(actions);
        await typedPreview(app);
        send(app.stdin);
        await app.frame(has("Cancelled; nothing changed."));
        await new Promise((r) => setTimeout(r, 100));
        expect(save, name).not.toHaveBeenCalled();
        expect(await readFile(settingsFile(), "utf8"), name).toBe(before);
        expect(await tree(join(root, "backups")), name).toEqual([]);
        cleanup();
      }
      const actions = bindActions(env);
      const save = vi.spyOn(actions, "saveModel");
      const app = open(actions);
      await typedPreview(app);
      app.stdin.write("y");
      await app.frame(hasWrapped("(undo: factory setup restore"));
      await new Promise((r) => setTimeout(r, 100));
      expect(save).toHaveBeenCalledTimes(1);
    });
  });
});
