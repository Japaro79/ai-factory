import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectRegistry } from "../../src/adapters/projectRegistry.ts";
import { Backups } from "../../src/harness/backups.ts";
import { renderAgents } from "../../src/harness/install.ts";
import { bindActions, loadModels, loadOverview, loadRoles, previewModel, saveModel, type TuiEnv } from "../../src/tui/state.ts";

let root: string;
let home: string;
let env: TuiEnv;
let registry: ProjectRegistry;
const settingsFile = () => join(root, "harness.json");
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "factory-tui-models-"));
  home = join(root, "home");
  await mkdir(home);
  // Never the real home: every write of these tests goes under the temp folder.
  expect(resolve(home)).not.toBe(resolve(homedir()));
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

/** A harness.json with other keys around the models, written the way a user would. */
const SEEDED = {
  style: "neutral",
  preset: "rules",
  agents: { "factory-builder": { "claude-code": "opus", opencode: "openai/gpt-5.5" } },
  custom: { keep: [1, 2, 3] },
};
const seed = (value: unknown = SEEDED) => writeFile(settingsFile(), `${JSON.stringify(value, null, 2)}\n`);
const stored = async () => JSON.parse(await readFile(settingsFile(), "utf8"));

describe("tui models state", () => {
  it("lists every shipped subagent with its model per agent, or none when harness.json has no entry", async () => {
    await seed();
    const table = await loadModels(env);
    expect(table.file).toBe(settingsFile());
    // Codex has no subagent files, so it takes no model.
    expect(table.agents).toEqual(["claude-code", "opencode", "antigravity"]);
    expect(table.subagents.map((s) => s.name)).toEqual((await renderAgents()).map((a) => a.name));
    expect(table.subagents.find((s) => s.name === "factory-builder")?.models).toEqual({ "claude-code": "opus", opencode: "openai/gpt-5.5" });
    expect(table.subagents.find((s) => s.name === "factory-explorer")?.models).toEqual({});
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("keeps an entry harness.json has for a subagent the harness no longer ships, so the list matches the file", async () => {
    await seed({ agents: { "old-helper": { opencode: "x/y" } } });
    const table = await loadModels(env);
    expect(table.subagents.at(-1)).toEqual({ name: "old-helper", models: { opencode: "x/y" } });
  });

  it("saving a model writes the same harness.json as the hand edit, with a backup restore undoes", async () => {
    await seed();
    const before = await readFile(settingsFile(), "utf8");
    const preview = await previewModel(env, "factory-explorer", "opencode", "  anthropic/claude-sonnet-5-5 ");
    expect(preview).toMatchObject({ file: settingsFile(), subagent: "factory-explorer", agent: "opencode", from: undefined, to: "anthropic/claude-sonnet-5-5", changed: true });
    expect(preview.outcome).toEqual({
      code: 0,
      lines: [{ text: `factory-explorer model for opencode: would store anthropic/claude-sonnet-5-5 in ${settingsFile()}`, error: false }],
    });
    // The preview wrote nothing.
    expect(await readFile(settingsFile(), "utf8")).toBe(before);
    expect(await tree(join(root, "backups"))).toEqual([]);

    const result = await saveModel(env, "factory-explorer", "opencode", "  anthropic/claude-sonnet-5-5 ");
    expect(result.code).toBe(0);
    const match = result.lines[0]?.text.match(
      /^factory-explorer model for opencode: anthropic\/claude-sonnet-5-5 stored in (.+), backup (\S+) \(undo: factory setup restore (\S+)\)$/,
    );
    expect(match?.[1]).toBe(settingsFile());
    expect(match?.[3]).toBe(match?.[2]);

    const handEdit = structuredClone(SEEDED) as Record<string, any>;
    handEdit.agents["factory-explorer"] = { opencode: "anthropic/claude-sonnet-5-5" };
    expect(await stored()).toEqual(handEdit);

    await env.backups.restore(match![2]!);
    expect(await readFile(settingsFile(), "utf8")).toBe(before);
  });

  it("clearing a model removes its entry, and the subagent's when it was the last one", async () => {
    await seed();
    const preview = await previewModel(env, "factory-builder", "claude-code", "");
    expect(preview).toMatchObject({ from: "opus", to: undefined, changed: true });
    expect((await saveModel(env, "factory-builder", "claude-code", "")).code).toBe(0);
    const handEdit = structuredClone(SEEDED) as Record<string, any>;
    delete handEdit.agents["factory-builder"]["claude-code"];
    expect(await stored()).toEqual(handEdit);

    expect((await saveModel(env, "factory-builder", "opencode", "   ")).code).toBe(0);
    delete handEdit.agents;
    expect(await stored()).toEqual(handEdit);
  });

  it("a value equal to the stored one changes nothing and takes no backup", async () => {
    await seed();
    const before = await readFile(settingsFile(), "utf8");
    const preview = await previewModel(env, "factory-builder", "claude-code", "opus");
    expect(preview.changed).toBe(false);
    expect(preview.outcome).toEqual({ code: 0, lines: [{ text: `Nothing to change: factory-builder already uses opus for claude-code.`, error: false }] });
    expect(await saveModel(env, "factory-builder", "claude-code", "opus")).toEqual({ code: 0, lines: [] });
    expect(await readFile(settingsFile(), "utf8")).toBe(before);
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("a harness.json that is not plain JSON is refused in the preview, writing nothing", async () => {
    await writeFile(settingsFile(), "{ // mine\n}");
    const preview = await previewModel(env, "factory-builder", "opencode", "x/y");
    expect(preview.changed).toBe(false);
    expect(preview.outcome.code).toBe(1);
    expect(preview.outcome.lines.at(-1)).toEqual({ text: expect.stringContaining("is not plain JSON"), error: true });
    expect(await readFile(settingsFile(), "utf8")).toBe("{ // mine\n}");
    expect(await tree(join(root, "backups"))).toEqual([]);
  });

  it("shows the AI per factory role of each registered project, Claude by default, from its config", async () => {
    const example = JSON.parse(await readFile("examples/project.json", "utf8"));
    example.reviewers.security = { provider: "codex", allowUnconfinedReads: true };
    example.reviewers.code = { provider: "codex", model: "gpt-5.5", allowUnconfinedReads: true };
    const repo = join(root, "repo");
    await mkdir(join(repo, ".factory"), { recursive: true });
    const configPath = join(repo, ".factory", "project.json");
    await writeFile(configPath, JSON.stringify(example));
    const brokenRepo = join(root, "broken");
    await mkdir(brokenRepo);
    await registry.add({ repoPath: repo, configPath });
    await registry.add({ repoPath: brokenRepo, configPath: join(brokenRepo, "missing.json") });
    const registryBefore = await readFile(join(root, "projects.json"), "utf8");
    const configBefore = await readFile(configPath, "utf8");

    const projects = await loadRoles(env);
    expect(projects[0]).toEqual({
      name: "repo",
      configPath,
      roles: [
        { role: "specWriter", provider: "claude", model: example.specWriter.model },
        { role: "builder", provider: "claude", model: example.builder.model },
        { role: "reviewers.security", provider: "codex", model: "codex default" },
        { role: "reviewers.ux", provider: "claude", model: example.reviewers.ux.model },
        { role: "reviewers.ui", provider: "claude", model: example.reviewers.ui.model },
        { role: "reviewers.code", provider: "codex", model: "gpt-5.5" },
        { role: "memory.lessonWriter", provider: "claude", model: "claude-sonnet-5-5" },
      ],
    });
    expect(projects[1]).toMatchObject({ name: "broken", configPath: join(brokenRepo, "missing.json"), error: expect.stringContaining("ENOENT") });
    // Read-only: neither the config nor the registry changed.
    expect(await readFile(configPath, "utf8")).toBe(configBefore);
    expect(await readFile(join(root, "projects.json"), "utf8")).toBe(registryBefore);
    const actions = bindActions(env) as unknown as Record<string, unknown>;
    expect(Object.keys(actions).filter((name) => /role/i.test(name))).toEqual(["loadRoles"]);
  });

  it("shows no project when none is registered", async () => {
    expect(await loadRoles(env)).toEqual([]);
    expect(await loadRoles({ ...env, projects: undefined })).toEqual([]);
  });

  it("loads the agents and settings together, a load error becoming a message instead of a rejection", async () => {
    expect(await loadOverview(env)).toEqual({
      agents: [
        { agent: "claude-code", installed: false },
        { agent: "codex", installed: false },
        { agent: "opencode", installed: false },
        { agent: "antigravity", installed: false },
      ],
      settings: { preset: "full", style: "mentor" },
    });
    const actions = bindActions({ ...env, projects: { list: () => Promise.reject(new Error("registry unreadable")) } });
    expect(await actions.loadRoles()).toEqual({ error: "registry unreadable" });
    expect(await actions.loadModels()).toMatchObject({ value: { file: settingsFile() } });
  });

  it("refuses to edit a model when harness.json's root is not a plain object, on preview and on save, writing nothing", async () => {
    for (const text of ["[]", '["agents"]', '"text"', "7", "true", "null"]) {
      await writeFile(settingsFile(), text);
      const preview = await previewModel(env, "factory-builder", "opencode", "x/y");
      expect(preview.changed).toBe(false);
      expect(preview.outcome.code).toBe(1);
      expect(preview.outcome.lines.at(-1)).toEqual({ text: expect.stringContaining("is not an object"), error: true });
      const saved = await saveModel(env, "factory-builder", "opencode", "x/y");
      expect(saved.code).toBe(1);
      expect(saved.lines.at(-1)).toEqual({ text: expect.stringContaining("is not an object"), error: true });
      expect(await readFile(settingsFile(), "utf8")).toBe(text);
      expect(await tree(join(root, "backups"))).toEqual([]);
    }
  });

  it("says why the table is empty when harness.json is not valid JSON or its root is not an object", async () => {
    await writeFile(settingsFile(), "{ // mine\n}");
    expect(await loadModels(env)).toMatchObject({ file: settingsFile(), subagents: [], problem: expect.stringContaining("not valid JSON") });
    await writeFile(settingsFile(), "[1]");
    expect(await loadModels(env)).toMatchObject({ subagents: [], problem: expect.stringContaining("not a JSON object") });
    for (const text of ["", "  \n", "{}"]) {
      await writeFile(settingsFile(), text);
      const table = await loadModels(env);
      expect(table.problem).toBeUndefined();
      expect(table.subagents.length).toBeGreaterThan(0);
    }
  });

  it("names the project, the config file and the kind of problem of an unreadable config, never text from the file", async () => {
    const example = JSON.parse(await readFile("examples/project.json", "utf8"));
    const configs: Record<string, string> = {
      "bad-json": '{"target": "leak-marker-json',
      "bad-env": JSON.stringify({ ...example, target: { ...example.target, readOnlyPaths: ["${LEAK_MARKER_UNSET}/leak-marker-value"] } }),
      "bad-schema": JSON.stringify({ ...example, reviewers: { ...example.reviewers, security: { provider: "leak-marker-zod" } } }),
      "missing": "",
    };
    for (const [name, text] of Object.entries(configs)) {
      const repo = join(root, name);
      await mkdir(repo);
      if (text) await writeFile(join(repo, "project.json"), text);
      await registry.add({ repoPath: repo, configPath: join(repo, "project.json") });
    }
    const projects = await loadRoles(env);
    const errors = Object.fromEntries(projects.map((p) => [p.name, p.error]));
    const at = (name: string) => `${name} (${join(root, name, "project.json")})`;
    expect(errors["bad-json"]).toBe(`Project ${at("bad-json")}: the config is not valid JSON.`);
    expect(errors["bad-env"]).toBe(`Project ${at("bad-env")}: the config uses an unset variable LEAK_MARKER_UNSET.`);
    expect(errors["bad-schema"]).toBe(`Project ${at("bad-schema")}: the config is not a valid config.`);
    expect(errors["missing"]).toBe(`Project ${at("missing")}: the config cannot be read (ENOENT).`);
    for (const project of projects) expect(JSON.stringify(project)).not.toContain("leak-marker");
  });
});
