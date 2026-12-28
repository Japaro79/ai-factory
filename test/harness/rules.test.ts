import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Backups } from "../../src/harness/backups.ts";
import { HARNESS_DIR, loadBlocks, planRules, applyPlan } from "../../src/harness/rules.ts";
import { listBlocks } from "../../src/harness/blocks.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "factory-harness-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const read = (p: string) => readFile(join(home, p), "utf8");
/** Never the user's real ~/.ai-factory/harness/personal.md: a path inside the temporary home that does not exist. */
const isolated = () => ({ personalFile: join(home, "no-personal.md") });

describe("loadBlocks", () => {
  it("loads the rules in their fixed order, with the personal block when the user has one", async () => {
    const personal = join(home, "personal.md");
    await writeFile(personal, "- No AI attribution in commits.\n");
    const names = (await loadBlocks({ withStyle: false, personalFile: personal })).map((b) => b.name);
    expect(names).toEqual(["voice", "personal", "memory", "conductor", "build-flow", "checkpoint", "remote-access", "codegraph"]);
    expect((await loadBlocks({ withStyle: false, personalFile: join(home, "none.md") })).map((b) => b.name)).not.toContain("personal");
  });

  it("folds the Mentor style into the voice block for agents without output styles", async () => {
    const [withStyle] = await loadBlocks({ withStyle: true, ...isolated() });
    const [plain] = await loadBlocks({ withStyle: false, ...isolated() });
    expect(withStyle!.body).toContain("## Teaching");
    expect(withStyle!.body).not.toContain("keep-coding-instructions");
    expect(plain!.body).not.toContain("## Teaching");
  });

  it("keeps the always-loaded rules within their word budget, so situational procedures live in skills", async () => {
    const words = (await loadBlocks({ withStyle: false, ...isolated() })).reduce((n, b) => n + b.body.split(/\s+/).filter(Boolean).length, 0);
    expect(words).toBeLessThanOrEqual(2_300);
  });

  it("points only to skills the harness ships", async () => {
    const named = new Set<string>();
    for (const block of await loadBlocks({ withStyle: false, ...isolated() })) {
      for (const m of block.body.matchAll(/`([a-z0-9-]+)` skill/g)) named.add(m[1]!);
    }
    expect([...named].sort()).toEqual(["checkpoint-review", "delegated-writers", "factory-defect-report", "feature-flow"]);
    for (const name of named) expect(await readFile(join(HARNESS_DIR, "skills", name, "SKILL.md"), "utf8")).toContain(`name: ${name}`);
  });

  it("keeps each moved rule in exactly one place across the rules and their skills", async () => {
    const rules = (await loadBlocks({ withStyle: false, ...isolated() })).map((b) => b.body);
    const skills = await Promise.all(
      ["feature-flow", "delegated-writers", "checkpoint-review", "factory-defect-report"].map((n) => readFile(join(HARNESS_DIR, "skills", n, "SKILL.md"), "utf8")),
    );
    const all = [...rules, ...skills].join("\n").replace(/\s+/g, " ");
    for (const phrase of ["Allowed edit surfaces` heading", "report_and_continue", "factory check capture --challenge", "factory gate capture --file", "Route record:", "already_reviewed` means this exact range", "Workers that must return strict JSON"]) {
      expect(all.split(phrase).length - 1, phrase).toBe(1);
    }
  });

  it("keeps every consent, safety limit and high-risk item in the always-loaded rules", async () => {
    const all = (await loadBlocks({ withStyle: false, ...isolated() })).map((b) => b.body).join("\n").replace(/\s+/g, " ");
    for (const rule of [
      "read-only: no edits, writers or implementation artifacts unless the user asks for a change",
      "None of this is permission to publish, destroy, widen scope or skip a tool's own consent",
      "Commit only when the user asks",
      "Push, pull requests and merges are the user's decisions",
      "Ask before destructive git operations, publishing or irreversible file changes",
      "only on the user's yes to this change",
      "never switch it on or off yourself",
      "never permission to commit, push, merge or release",
      "never probe the destination to find out",
      "Never use or initialize an enclosing repository",
      "ambiguous or conditional, ask one question and stay read-only",
      "with the new input, against a copy of the base commit",
      "run all the checks that apply",
    ]) expect(all, rule).toContain(rule);
    for (const item of ["1. data or irreversible effects", "2. security:", "3. contracts others consume:", "4. concurrency:", "5. delivery or environment:", "6. anything where no test"]) {
      expect(all, item).toContain(item);
    }
  });

  it("never installs the delegated CodeGraph rules as a main-session block", async () => {
    const blocks = await loadBlocks({ withStyle: false, ...isolated() });
    expect(blocks.map((b) => b.name)).not.toContain("codegraph-agents");
    expect(blocks.find((b) => b.name === "codegraph")!.body).toContain("factory codegraph init --cwd");
  });

  it("states the shared rules the same way in the rules and in the skills", async () => {
    const flat = async (...path: string[]) => (await readFile(join(HARNESS_DIR, ...path), "utf8")).replace(/\s+/g, " ");
    const skill = (name: string) => flat("skills", name, "SKILL.md");
    // About 400 production lines is a hint everywhere; only the target repository can make it a limit.
    expect(await flat("rules", "build-flow.md")).toContain("(tests and docs excluded) is a planning hint, never a cap");
    for (const name of ["check-defects", "stacked-prs"]) {
      expect(await skill(name), name).toContain("lines of production code (tests and docs excluded) is a planning hint");
      expect(await skill(name), name).not.toMatch(/STOP for a stack|Split PRs over/);
    }
    for (const name of ["feature-flow", "commit-slices"]) expect(await skill(name), name).toContain("keep one PR and say why");
    // Crossfire reviewers return strict JSON, and a finding closes with the same evidence its fixer may record.
    expect(await flat("skills", "_common", "skill-paths.md")).toContain("Workers that must return strict JSON do not report it");
    expect(await skill("crossfire")).toContain("focused test, runtime evidence or justified N/A");
    // An independent verifier is for named high-risk items only.
    expect(await skill("check-defects")).toContain("only when the change names a high-risk item");
    // Reading the task's repository with the signed-in gh session is allowed; everything else keeps its permission.
    expect(await flat("rules", "remote-access.md")).toContain("reading the repository the task is about");
    expect(await skill("pr-ready")).not.toContain("Before reading anything on the target host");
    expect(await skill("pr-ready")).toContain("before any write");
  });

  it("never names the project it is based on inside the rules agents read", async () => {
    for (const block of await loadBlocks({ withStyle: true, ...isolated() })) expect(block.body.toLowerCase()).not.toMatch(/gentle|engram|\bodd\b|\brdd\b/);
  });
});

describe("planRules and applyPlan", () => {
  it("writes the blocks into Claude Code's CLAUDE.md, keeps the user's own text and installs the Mentor style", async () => {
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", "CLAUDE.md"), "# My notes\nkeep me\n");
    const backups = new Backups(join(home, ".ai-factory", "backups"));
    const result = await applyPlan(await planRules("claude-code", home, isolated()), backups);
    const doc = await read(".claude/CLAUDE.md");
    expect(doc.startsWith("# My notes\nkeep me\n")).toBe(true);
    expect(listBlocks(doc)).toEqual(["voice", "memory", "conductor", "build-flow", "checkpoint", "remote-access", "codegraph"]);
    expect(await read(".claude/output-styles/mentor.md")).toContain("name: Mentor");
    expect(result.backupId).toBeTruthy();
  });

  it("writes AGENTS.md for Codex and OpenCode with the style folded in", async () => {
    for (const [agent, file] of [["codex", ".codex/AGENTS.md"], ["opencode", ".config/opencode/AGENTS.md"]] as const) {
      await applyPlan(await planRules(agent, home, isolated()), new Backups(join(home, "b")));
      const doc = await read(file);
      expect(listBlocks(doc)[0]).toBe("voice");
      expect(doc).toContain("## Teaching");
    }
  });

  it("writes one always-on rule file per block for Antigravity and removes only its own stale files", async () => {
    const rules = join(home, ".gemini", "config", "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "ai-factory-99-old.md"), "---\ntrigger: always_on\n---\n\nold\n");
    await writeFile(join(rules, "my-rule.md"), "mine\n");
    await applyPlan(await planRules("antigravity", home, isolated()), new Backups(join(home, "b")));
    const voice = await read(".gemini/config/rules/ai-factory-01-voice.md");
    expect(voice.startsWith("---\ntrigger: always_on\n---\n\n")).toBe(true);
    expect(await read(".gemini/config/rules/ai-factory-05-build-flow.md")).toContain("# Build Flow");
    await expect(read(".gemini/config/rules/ai-factory-99-old.md")).rejects.toThrow();
    expect(await read(".gemini/config/rules/my-rule.md")).toBe("mine\n");
  });

  it("is idempotent: a second run plans no writes", async () => {
    await applyPlan(await planRules("codex", home, isolated()), new Backups(join(home, "b")));
    expect((await planRules("codex", home, isolated())).writes).toEqual([]);
  });

  it("backs up every file before writing and restores the exact previous state", async () => {
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "AGENTS.md"), "original\n");
    const backups = new Backups(join(home, ".ai-factory", "backups"));
    const { backupId } = await applyPlan(await planRules("codex", home, isolated()), backups);
    expect(await read(".codex/AGENTS.md")).not.toBe("original\n");
    await backups.restore(backupId!);
    expect(await read(".codex/AGENTS.md")).toBe("original\n");
  });

  it("a dry run plans but writes nothing", async () => {
    const plan = await planRules("opencode", home, isolated());
    expect(plan.writes.map((w) => w.path)).toEqual([join(home, ".config", "opencode", "AGENTS.md")]);
    await expect(read(".config/opencode/AGENTS.md")).rejects.toThrow();
  });

  it("ships its rules from the repository's harness folder", () => {
    expect(HARNESS_DIR.replace(/\\/g, "/")).toMatch(/\/harness$/);
  });
});
