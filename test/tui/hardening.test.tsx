import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Backups } from "../../src/harness/backups.ts";
import { ConfigApp } from "../../src/tui/ConfigApp.tsx";
import { initialModel, reduce, type Model } from "../../src/tui/navigation.ts";
import { bindActions, loadOverview, settle, type AgentsOverview, type TuiActions, type TuiEnv } from "../../src/tui/state.ts";

const DOWN = "\u001B[B";
const ENTER = "\r";

let root: string;
let home: string;
let env: TuiEnv;
const settingsFile = () => join(root, "harness.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-tui-hardening-"));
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
/** Like `has`, but whitespace-blind: the 100-column test terminal may wrap the line anywhere, whatever the temp folder length. */
const hasWrapped = (text: string) => (frame: string) => frame.replace(/\s+/g, "").includes(text.replace(/\s+/g, ""));

function open(actions: TuiActions = bindActions(env)) {
  const app = render(<ConfigApp actions={actions} />);
  const frame = (check: (frame: string) => boolean) => frameWhere(app.lastFrame, check);
  return { ...app, frame };
}

describe("tui state guarded loads", () => {
  it("loads the agents and settings together", async () => {
    expect(await loadOverview(env)).toEqual({
      agents: [
        { agent: "claude-code", installed: false },
        { agent: "codex", installed: false },
        { agent: "opencode", installed: false },
        { agent: "antigravity", installed: false },
      ],
      settings: { preset: "full", style: "mentor" },
    });
    expect(await bindActions(env).loadOverview()).toEqual(await loadOverview(env));
  });

  it("turns a rejected read into its message instead of a rejection", async () => {
    expect(await settle(() => Promise.reject(new Error("disk gone")))).toEqual({ error: "disk gone" });
    expect(await settle(async () => 42)).toEqual({ value: 42 });
  });
});

describe("factory config hardening", () => {
  const failing = (actions: TuiActions, after = 0): TuiActions => {
    let calls = 0;
    const fail = <T,>(real: () => Promise<T>) => () => (calls++ < after ? real() : Promise.reject(new Error("disk gone")));
    return { ...actions, loadAgents: fail(actions.loadAgents), loadOverview: fail(actions.loadOverview) };
  };

  it("shows a load error as a message instead of reading forever", async () => {
    const app = open(failing(bindActions(env)));
    const frame = await app.frame(has("Could not read the agents: disk gone"));
    expect(frame).not.toContain("Reading the agents...");
  });

  it("shows the result with its backup line even when the reload after a real run fails", async () => {
    const app = open(failing(bindActions(env), 1));
    await app.frame(has("> claude-code"));
    app.stdin.write(DOWN);
    await app.frame(has("> codex"));
    app.stdin.write(ENTER);
    await app.frame(has("> install"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to run it"));
    app.stdin.write("y");
    const frame = await app.frame(hasWrapped("(undo: factory setup restore"));
    expect(hasWrapped("Could not read the agents: disk gone")(frame)).toBe(true);
    expect(frame).not.toContain("Running factory setup");
  });

  it("y on a failed dry run writes nothing and goes back", async () => {
    await writeFile(settingsFile(), JSON.stringify({ style: "loud" }));
    const actions = bindActions(env);
    const run = vi.spyOn(actions, "run");
    const app = open(actions);
    await app.frame(has("> claude-code"));
    app.stdin.write(DOWN);
    await app.frame(has("> codex"));
    app.stdin.write(ENTER);
    await app.frame(has("> install"));
    app.stdin.write(ENTER);
    await app.frame(has("The dry run failed (exit 1)"));
    app.stdin.write("y");
    const frame = await app.frame(has("Cancelled; nothing changed."));
    expect(frame).toContain("> codex");
    expect(run).not.toHaveBeenCalled();
    expect(await tree(home)).toEqual([]);
    expect(await tree(join(root, "backups"))).toEqual([]);
    expect(await readFile(settingsFile(), "utf8")).toBe(JSON.stringify({ style: "loud" }));
  });

  describe("keys of one stdin chunk act on the state the key before left", () => {
    const toInstallPreview = async (app: ReturnType<typeof open>) => {
      await app.frame(has("> claude-code"));
      app.stdin.write(DOWN);
      await app.frame(has("> codex"));
      app.stdin.write(ENTER);
      await app.frame(has("> install"));
      app.stdin.write(ENTER);
      await app.frame(has("Press y to run it"));
    };

    it("a key that cancels the preview is not followed by a run in the same chunk", async () => {
      for (const cancel of ["\u007F", DOWN]) {
        const actions = bindActions(env);
        const run = vi.spyOn(actions, "run");
        const app = open(actions);
        await toInstallPreview(app);
        app.stdin.write(`${cancel}y`);
        await app.frame(has("Cancelled; nothing changed."));
        await new Promise((r) => setTimeout(r, 100));
        expect(run).not.toHaveBeenCalled();
        expect(await tree(home)).toEqual([]);
        expect(await tree(join(root, "backups"))).toEqual([]);
        cleanup();
      }
    });

    it("a second y in the same chunk runs nothing more", async () => {
      const actions = bindActions(env);
      const run = vi.spyOn(actions, "run");
      const app = open(actions);
      await toInstallPreview(app);
      app.stdin.write(`y${DOWN}y`);
      await app.frame(hasWrapped("(undo: factory setup restore"));
      await new Promise((r) => setTimeout(r, 100));
      expect(run).toHaveBeenCalledTimes(1);
      expect(await readdir(join(root, "backups"))).toHaveLength(1);
    });
  });

  it("refreshes Health after a real write, and on r", async () => {
    const actions = bindActions(env);
    const loadHealth = vi.spyOn(actions, "loadHealth");
    const app = open(actions);
    await app.frame(has("> claude-code"));
    app.stdin.write("5");
    await app.frame((f) => /skip\s+codex\s+not installed/.test(f));
    expect(loadHealth).toHaveBeenCalledTimes(1);
    app.stdin.write("r");
    await vi.waitFor(() => expect(loadHealth).toHaveBeenCalledTimes(2));
    await app.frame(has("failed, "));

    app.stdin.write("1");
    await app.frame(has("[1 Agents]"));
    app.stdin.write(DOWN);
    await app.frame(has("> codex"));
    app.stdin.write(ENTER);
    await app.frame(has("> install"));
    app.stdin.write(ENTER);
    await app.frame(has("Press y to run it"));
    app.stdin.write("y");
    await app.frame(hasWrapped("(undo: factory setup restore"));
    app.stdin.write("x");
    await app.frame((f) => /> codex\s+installed/.test(f));
    app.stdin.write("5");
    const frame = await app.frame((f) => f.includes("failed, ") && !/skip\s+codex\s+not installed/.test(f));
    expect(frame).toMatch(/\[5 Health\]/);
    expect(loadHealth).toHaveBeenCalledTimes(3);
  });

  it("caps long output to the terminal height so the confirm prompt stays visible", async () => {
    const lines = Array.from({ length: 80 }, (_, i) => ({ text: `codex: would write file-${i}`, error: false }));
    const actions: TuiActions = { ...bindActions(env), preview: async () => ({ code: 0, lines }) };
    const app = open(actions);
    await app.frame(has("> claude-code"));
    app.stdin.write(DOWN);
    await app.frame(has("> codex"));
    app.stdin.write(ENTER);
    await app.frame(has("> install"));
    app.stdin.write(ENTER);
    const frame = await app.frame(has("Press y to run it"));
    expect(frame).toContain("codex: would write file-0");
    expect(frame).not.toContain("codex: would write file-79");
    const shown = frame.split("\n").filter((l) => l.includes("would write file-")).length;
    expect(frame).toContain(`… ${80 - shown} more lines`);
    // The fallback height is 24 rows when the terminal reports none.
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
  });
  describe("a key acts on the screen and selection the key before it left, and a y only on a painted prompt", () => {
    const BACKTAB = "\u001B[Z";
    const TAB = "\t";

    it("never opens or runs an agent action behind another screen", async () => {
      const cases: [string, (stdin: { write: (data: string) => void }) => void][] = [
        ["shift-tab then Enter in one chunk", (stdin) => stdin.write(`${BACKTAB}${ENTER}`)],
        ["2 then Enter in one tick", (stdin) => (stdin.write("2"), stdin.write(ENTER))],
        ["Tab then Enter in one tick", (stdin) => (stdin.write(TAB), stdin.write(ENTER))],
      ];
      for (const [name, send] of cases) {
        const actions = bindActions(env);
        const preview = vi.spyOn(actions, "preview");
        const run = vi.spyOn(actions, "run");
        const app = open(actions);
        await app.frame(has("> claude-code"));
        send(app.stdin);
        await new Promise((r) => setTimeout(r, 100));
        app.stdin.write(ENTER);
        await new Promise((r) => setTimeout(r, 50));
        app.stdin.write("y");
        await new Promise((r) => setTimeout(r, 100));
        expect(preview, name).not.toHaveBeenCalled();
        expect(run, name).not.toHaveBeenCalled();
        expect(await tree(home), name).toEqual([]);
        cleanup();
      }
    });

    it("opens the actions of the agent a Down in the same chunk selected", async () => {
      const app = open();
      await app.frame(has("> claude-code"));
      app.stdin.write(`${DOWN}${ENTER}`);
      const frame = await app.frame(has("choose an action"));
      expect(frame).toContain("codex: choose an action");
    });

    const readyActions = (): TuiActions => ({
      ...bindActions(env),
      preview: async () => ({ code: 0, lines: [] }),
      run: vi.fn(async () => ({ code: 0, lines: [{ text: "done", error: false }] })),
    });

    it("ignores a y that arrives before the preview prompt is painted, and never queues it", async () => {
      const actions = readyActions();
      const app = open(actions);
      await app.frame(has("> claude-code"));
      app.stdin.write(ENTER);
      await app.frame(has("> install"));
      app.stdin.write(ENTER);
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(app.lastFrame()).not.toContain("Press y to run it");
      app.stdin.write("y");
      await app.frame(has("Press y to run it"));
      await new Promise((r) => setTimeout(r, 100));
      expect(actions.run).not.toHaveBeenCalled();
      expect(app.lastFrame()).toContain("Press y to run it");
    });

    it("runs a confirmed action exactly once when the prompt is painted", async () => {
      const actions = readyActions();
      const app = open(actions);
      await app.frame(has("> claude-code"));
      app.stdin.write(ENTER);
      await app.frame(has("> install"));
      app.stdin.write(ENTER);
      await app.frame(has("Press y to run it"));
      app.stdin.write("y");
      await app.frame(has("Ran: factory setup install --agent claude-code"));
      await new Promise((r) => setTimeout(r, 100));
      expect(actions.run).toHaveBeenCalledTimes(1);
    });
  });
  describe("only an unmodified y confirms a painted preview", () => {
    const modified: [string, (stdin: { write: (data: string) => void }) => void][] = [
      ["Ctrl+Y", (stdin) => stdin.write("\u0019")],
      ["ESC y in one chunk", (stdin) => stdin.write("\u001By")],
      ["ESC then y in one tick", (stdin) => (stdin.write("\u001B"), stdin.write("y"))],
    ];
    const installed = async (): Promise<AgentsOverview> => ({
      agents: [{ agent: "claude-code", installed: true }],
      settings: { preset: "full", style: "mentor" },
    });

    const cancelled = async (name: string, open1: () => TuiActions, toPreview: (app: ReturnType<typeof open>) => Promise<void>, send: (stdin: { write: (data: string) => void }) => void) => {
      const actions = open1();
      const app = open(actions);
      await toPreview(app);
      await app.frame(has("Press y to run it"));
      send(app.stdin);
      await app.frame(has("Cancelled; nothing changed."));
      await new Promise((r) => setTimeout(r, 100));
      expect(actions.run, name).not.toHaveBeenCalled();
      expect(await tree(home), name).toEqual([]);
      expect(await tree(join(root, "backups")), name).toEqual([]);
      cleanup();
    };
    const ready = (overview?: () => Promise<AgentsOverview>): TuiActions => ({
      ...bindActions(env),
      ...(overview ? { loadOverview: overview } : {}),
      preview: async () => ({ code: 0, lines: [] }),
      run: vi.fn(async () => ({ code: 0, lines: [] })),
    });

    it("Ctrl+Y, Alt+Y and ESC y cancel an install preview instead of running it", async () => {
      for (const [name, send] of modified) {
        await cancelled(
          name,
          () => ready(),
          async (app) => {
            await app.frame(has("> claude-code"));
            app.stdin.write(ENTER);
            await app.frame(has("> install"));
            app.stdin.write(ENTER);
          },
          send,
        );
      }
    });

    it("ESC y cancels an uninstall preview instead of running it", async () => {
      await cancelled(
        "uninstall",
        () => ready(installed),
        async (app) => {
          await app.frame(has("installed"));
          app.stdin.write(ENTER);
          await app.frame(has("> sync"));
          app.stdin.write(DOWN);
          await app.frame(has("> uninstall"));
          app.stdin.write(ENTER);
        },
        modified[1]![1],
      );
    });

    it("a modified y cancels a preview whose prompt is not painted yet", () => {
      const key = { upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, return: false, escape: false, tab: false, shift: false, backspace: false, delete: false, ctrl: false, meta: false };
      const preview: Model = { ...initialModel, view: { kind: "preview", agent: "codex", action: "install", outcome: { code: 0, lines: [] } } };
      for (const modifier of [{ ctrl: true }, { meta: true }, { super: true }, { hyper: true }, { eventType: "release" as const }]) {
        const step = reduce(preview, { type: "key", input: "y", key: { ...key, ...modifier } });
        expect(step.model.view).toEqual({ kind: "list", notice: "Cancelled; nothing changed." });
      }
    });
  });

  describe("under Ink's own throttled rendering", () => {
    const noop = () => {};
    class FakeStdin extends EventEmitter {
      isTTY = true;
      data: string | null = null;
      setEncoding = noop; setRawMode = noop; resume = noop; pause = noop; ref = noop; unref = noop;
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
      for (const deadline = Date.now() + 8000; !check(); await new Promise((r) => setImmediate(r))) {
        if (Date.now() > deadline) throw new Error("never observed");
      }
    };

    it("takes a y only after a written frame carries the prompt, and then runs exactly once", async () => {
      const stdout = new FakeTty();
      const stdin = new FakeStdin();
      let previewed = false;
      const run = vi.fn(async () => ({ code: 0, lines: [] }));
      const actions: TuiActions = {
        ...bindActions(env),
        preview: async () => {
          previewed = true;
          return { code: 0, lines: [] };
        },
        run,
      };
      // One frame per second, so the prompt frame is held back well after the preview is on the model.
      const instance = inkRender(<ConfigApp actions={actions} />, { stdout: stdout as never, stdin: stdin as never, stderr: new FakeTty() as never, debug: false, interactive: true, maxFps: 1, exitOnCtrlC: false, patchConsole: false });
      try {
        const written = (text: string) => stdout.frames.some((frame) => frame.includes(text));
        await until(() => written("> claude-code"));
        stdin.write(ENTER);
        await until(() => written("> install"));
        stdin.write(ENTER);
        await until(() => previewed);
        expect(written("Press y to run it")).toBe(false);
        stdin.write("y");
        await until(() => written("Press y to run it"));
        expect(run).not.toHaveBeenCalled();
        stdin.write("y");
        await until(() => run.mock.calls.length > 0);
        await new Promise((r) => setTimeout(r, 100));
        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        instance.unmount();
      }
    });
  });
});
