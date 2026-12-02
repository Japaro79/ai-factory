import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Backups } from "../../src/harness/backups.ts";
import { setupAgents } from "../../src/harness/setup.ts";

// Makes one chosen path undeletable on every OS: the injected rm throws for it and defers to the real one otherwise.
const failing = vi.hoisted(() => ({ suffix: undefined as string | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (path: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) => {
      if (failing.suffix && String(path).split("\\").join("/").endsWith(failing.suffix)) throw new Error(`EBUSY: resource busy or locked, unlink '${String(path)}'`);
      return actual.rm(path, options);
    },
  };
});

let root: string;
let home: string;
let out: string[];
let err: string[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-preset-partial-"));
  home = join(root, "home");
  await mkdir(home);
  await writeFile(join(root, "personal.md"), "Mine.\n");
  out = [];
  err = [];
  failing.suffix = undefined;
});
afterEach(async () => {
  failing.suffix = undefined;
  await rm(root, { recursive: true, force: true });
});

const settingsFile = () => join(root, "harness.json");
const run = (preset?: string, agentList?: string, style?: string, dryRun = false) =>
  setupAgents({
    action: "install",
    agentList,
    dryRun,
    home,
    backups: new Backups(join(root, "backups")),
    preset,
    style,
    planOptions: { factoryHome: "/opt/ai-factory", personalFile: join(root, "personal.md"), settingsFile: settingsFile() },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });

async function snapshot(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else files[relative(home, full).split(sep).join("/")] = await readFile(full, "utf8");
    }
  };
  await walk(home);
  return files;
}
const only = (files: Record<string, string>, prefix: string) => Object.fromEntries(Object.entries(files).filter(([k]) => k.startsWith(prefix)));

describe("a preset switch that fails partway", () => {
  it("reports the agent as stopped, prints the backup id, and restore brings every deleted file back byte for byte", async () => {
    expect(await run("full")).toBe(0);
    const before = await snapshot();
    out = [];
    err = [];
    failing.suffix = ".claude/agents/factory-verifier.md";

    expect(await run("minimal")).toBe(1);

    const line = err.find((l) => l.startsWith("claude-code: stopped after removing what the preset leaves out"));
    expect(line).toBeDefined();
    expect(line).toContain("EBUSY");
    expect(err.some((l) => l.startsWith("claude-code: skipped"))).toBe(false);
    const id = /backup (\S+) \(undo: factory setup restore (\S+)\)/.exec(line!);
    expect(id).not.toBeNull();
    expect(id![1]).toBe(id![2]);
    // Files really were deleted before the failure, so there is something to undo.
    const during = await snapshot();
    expect(Object.keys(only(during, ".claude/")).length).toBeLessThan(Object.keys(only(before, ".claude/")).length);
    // The other agents still switch as before.
    for (const agent of ["codex", "opencode", "antigravity"]) expect(err.some((l) => l.startsWith(`${agent}:`))).toBe(false);
    expect(Object.keys(during).some((f) => f.startsWith(".codex/skills/"))).toBe(false);
    expect(out.some((l) => l.startsWith("codex: preset minimal removed what it leaves out"))).toBe(true);

    failing.suffix = undefined;
    await new Backups(join(root, "backups")).restore(id![1]!);
    expect(only(await snapshot(), ".claude/")).toEqual(only(before, ".claude/"));
  });
});

describe("--preset together with --agent", () => {
  it("is refused when it would change the stored preset, before anything is written", async () => {
    expect(await run("full")).toBe(0);
    const before = await snapshot();
    const stored = await readFile(settingsFile(), "utf8");
    out = [];

    expect(await run("minimal", "codex")).toBe(1);

    expect(err).toEqual(["--preset applies to every agent, so it cannot be combined with --agent when it would change the stored preset (full). Run factory setup install --preset minimal without --agent."]);
    expect(out).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(await readFile(settingsFile(), "utf8")).toBe(stored);
  });

  it("is refused in a dry run too, and with nothing stored the default (full) is the stored one", async () => {
    expect(await run("rules", "codex", undefined, true)).toBe(1);
    expect(err[0]).toContain("(full)");
    expect(out).toEqual([]);
  });

  it("keeps working when the given preset equals the stored one, or the default when none is stored", async () => {
    expect(await run("full", "codex")).toBe(0);
    expect(err).toEqual([]);
    expect(await run("minimal")).toBe(0);
    expect(await run("minimal", "codex")).toBe(0);
    expect(err).toEqual([]);
  });

  it("leaves --style with --agent unchanged and --agent without --preset using the stored preset", async () => {
    expect(await run("minimal")).toBe(0);
    expect(await run(undefined, "codex", "neutral")).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ preset: "minimal", style: "neutral" });
  });
});
