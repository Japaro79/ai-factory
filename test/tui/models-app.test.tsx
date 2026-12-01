import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
/** The frame with the terminal's line wrapping undone, for long paths the 100-column test terminal wraps. */
const unwrapped = (frame: string) => frame.replace(/[ \t]*\n[ \t]*/g, " ");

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
    expect(frame).toContain(`Subagent models (${settingsFile()})`);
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
    expect(preview).toContain(`File: ${settingsFile()}`);
    expect(preview).toContain("A backup is taken first; undo with factory setup restore <id>.");
    expect(preview).toContain(`would store x/y in ${settingsFile()}`);
    app.stdin.write("y");
    const result = unwrapped(await app.frame(has("(undo: factory setup restore")));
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
    expect(preview).toContain(`would store sonnet-5 in ${settingsFile()}`);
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
    await app.frame(has("(undo: factory setup restore"));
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
    await app.frame(has("s previews factory setup sync --agent opencode"));
    const backups = await tree(join(root, "backups"));
    app.stdin.write("s");
    const frame = await app.frame(has("Press y to run it"));
    expect(frame).toMatch(/\[1 Agents\]/);
    expect(frame).toContain("Preview: factory setup sync --agent opencode --dry-run");
    expect(unwrapped(frame)).toMatch(/opencode: would write .*opencode\.json/);
    // The sync preview wrote nothing.
    expect(await tree(join(root, "backups"))).toEqual(backups);
  });

  it("shows the AI per factory role of each registered project read-only, with the file and key to edit", async () => {
    const example = JSON.parse(await readFile("examples/project.json", "utf8"));
    example.reviewers.security = { provider: "codex" };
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
    expect(unwrapped(frame)).toContain(`Project repo: ${configPath}`);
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
});
