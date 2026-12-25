import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkCommand, type CheckArgs } from "../../src/checkpoint/cli.ts";
import { CheckStore } from "../../src/checkpoint/store.ts";

let repo: string;
let home: string;
let settings: string;
let store: CheckStore;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "factory-capture-"));
  home = await mkdtemp(join(tmpdir(), "factory-capture-home-"));
  settings = join(home, "check.json");
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "core.autocrlf", "false");
  await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  await writeFile(join(repo, "run.ts"), 'import { exec } from "node:child_process";\nexport const go = () => exec("ls");\n');
  store = new CheckStore(repo, settings);
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/** The nonce of the last task printed for each target (a lens, the challenger or the confirmer), per worktree. */
let nonces: Map<string, string>;
beforeEach(() => {
  nonces = new Map();
});
const targetOf = (args: Partial<CheckArgs> | { lens?: string; agent?: string }) =>
  "lens" in args && args.lens ? args.lens : ("challenge" in args && args.challenge) || ("agent" in args && args.agent === "check-challenger") ? "challenge" : "confirm";

/**
 * Runs one `factory check` action; `input` is what the host agent pipes to capture on stdin. Like the host agent, a
 * result object without a `nonce` gets the nonce of the last task printed for its target; a string is sent as it is.
 */
async function run(args: Omit<CheckArgs, "cwd">, input?: unknown, cwd = repo) {
  const payload = input && typeof input === "object" && !("nonce" in input) ? { ...input, nonce: nonces.get(`${cwd}:${targetOf(args)}`) } : input;
  const stdin = async () => (typeof payload === "string" ? payload : JSON.stringify(payload));
  const r = await checkCommand({ ...args, cwd }, { settings, stdin });
  let body: any;
  try {
    body = JSON.parse(r.output);
  } catch {
    body = undefined;
  }
  for (const task of body?.tasks ?? []) nonces.set(`${cwd}:${targetOf(task)}`, task.nonce);
  return { code: r.code, output: r.output, body };
}

const review = (lenses = "security,proof") => run({ action: "review", lenses, reason: "new process call", consent: "yes" });
const lensResult = (findings: unknown[] = [], complete = true) => ({ complete, inspected: "every changed path", findings });
const finding = (over: Record<string, unknown> = {}) => ({
  location: "run.ts:2",
  severity: "critical",
  claim: "Runs a shell command",
  evidence: "deterministic",
  cause: "introduced",
  proof: ['+exec("ls")'],
  ...over,
});
const correct = () => writeFile(join(repo, "run.ts"), 'import { exec } from "node:child_process";\nexport const go = () => exec("pwd");\n');
const NONCE_MISMATCH = "the result does not answer this task (nonce mismatch); rerun the subagent with the task printed by factory check review";

describe("factory check review", () => {
  it("prints one subagent task per lens with the change file and the result schema, and calls no AI", async () => {
    const r = await review();
    expect(r.code).toBe(2);
    expect(r.body).toMatchObject({ outcome: "review_pending", stage: "lenses", capture: "factory check capture --lens <lens> --file <result.json>" });
    expect(r.body.tasks.map((t: any) => [t.lens, t.agent, t.reason])).toEqual([
      ["security", "check-security", "new process call"],
      ["proof", "check-proof", "new process call"],
    ]);
    const change = await readFile(r.body.tasks[0].changeFile, "utf8");
    expect(change).toContain("- run.ts (+2 -0)");
    expect(change).toContain('+export const go = () => exec("ls");');
    expect(r.body.tasks[0].schema).toMatchObject({ type: "object", required: expect.arrayContaining(["complete", "inspected", "findings"]) });
    expect(await store.isSealed(r.body.identity)).toBe(false);
  });

  it("keeps the check path free of any Claude SDK import", async () => {
    for (const file of ["cli.ts", "flow.ts", "schemas.ts", "instructions.ts", "store.ts"]) {
      const source = await readFile(join(import.meta.dirname, "../../src/checkpoint", file), "utf8");
      expect(source, file).not.toMatch(/claudeAgents|claude-agent-sdk/);
    }
  });

  it("refuses a change that is already sealed, and assess still reports it as already reviewed", async () => {
    await review("proof");
    expect((await run({ action: "capture", lens: "proof" }, lensResult())).code).toBe(0);
    const again = await review("proof");
    expect(again.code).toBe(1);
    expect(again.output).toMatch(/already reviewed and sealed/);
    expect((await run({ action: "assess" })).body).toMatchObject({ due: false, dueReason: "already_reviewed" });
  });
});

describe("factory check capture", () => {
  it("waits for every lens, then approves and seals the change with the same seal as before", async () => {
    const { body: pending } = await review();
    const first = await run({ action: "capture", lens: "security" }, lensResult([finding({ severity: "warning" })]));
    expect(first.code).toBe(2);
    expect(first.body).toMatchObject({ outcome: "review_pending", missing: ["proof"] });

    const file = join(home, "proof.json");
    await writeFile(file, JSON.stringify({ ...lensResult(), nonce: nonces.get(`${repo}:proof`) }));
    const done = await run({ action: "capture", lens: "proof", file });
    expect(done.code).toBe(0);
    expect(done.body).toMatchObject({ outcome: "approved", identity: pending.identity, lenses: ["security", "proof"], blockers: [] });
    expect(done.body.advisories).toEqual([expect.objectContaining({ id: "security-1", lens: "security", severity: "warning" })]);
    const seals = await store.seals();
    expect(seals).toHaveLength(1);
    expect(Object.keys(seals[0]!).sort()).toEqual(["advisories", "identity", "lenses", "outcome", "sealedAt"]);
    expect(seals[0]).toMatchObject({ identity: pending.identity, lenses: ["security", "proof"], outcome: "approved" });
    expect(existsSync(pending.tasks[0].changeFile)).toBe(false);
    expect((await run({ action: "capture", lens: "proof" }, lensResult())).output).toMatch(/no review waiting/i);
  });

  it("refuses a malformed result with the reason, storing and sealing nothing", async () => {
    const { body: pending } = await review("security");
    const bad = await run({ action: "capture", lens: "security" }, { complete: "yes", findings: [] });
    expect(bad.code).toBe(1);
    expect(bad.output).toMatch(/complete/);
    expect(bad.output).toMatch(/inspected/);
    expect((await run({ action: "capture", lens: "security" }, "not json")).code).toBe(1);
    expect((await run({ action: "capture", lens: "failure" }, lensResult())).output).toMatch(/not one of the lenses/i);
    expect(await store.isSealed(pending.identity)).toBe(false);
    expect((await run({ action: "capture", lens: "security" }, lensResult())).code).toBe(0);
  });

  it("refuses when the change moved since review", async () => {
    await review("security");
    await writeFile(join(repo, "run.ts"), "export const other = 2;\n");
    const r = await run({ action: "capture", lens: "security" }, lensResult());
    expect(r).toMatchObject({ code: 1, output: "the change moved since review; run factory check review again" });
  });

  it("allows one retry of an incomplete lens, then stops for a decision", async () => {
    await review("security");
    const retry = await run({ action: "capture", lens: "security" }, lensResult([], false));
    expect(retry.code).toBe(2);
    expect(retry.body).toMatchObject({ outcome: "review_pending", missing: ["security"], tasks: [expect.objectContaining({ lens: "security" })] });
    expect((await run({ action: "capture", lens: "security" }, lensResult())).code).toBe(0);

    await writeFile(join(repo, "run.ts"), "export const z = 1;\n");
    await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([], false));
    const twice = await run({ action: "capture", lens: "security" }, lensResult([], false));
    expect(twice.code).toBe(2);
    expect(twice.body).toMatchObject({ outcome: "needs_decision" });
    expect(twice.body.message).toMatch(/security lens could not inspect the whole change twice/);
  });

  it("sends inferential severe findings to the challenger; a refutation turns them into advisories", async () => {
    await review("security");
    const asked = await run({ action: "capture", lens: "security" }, lensResult([finding({ evidence: "inferential" })]));
    expect(asked.code).toBe(2);
    expect(asked.body).toMatchObject({ outcome: "review_pending", stage: "challenge", capture: "factory check capture --challenge --file <result.json>" });
    expect(asked.body.tasks).toEqual([expect.objectContaining({ agent: "check-challenger", findings: [expect.objectContaining({ id: "security-1" })] })]);
    expect(existsSync(asked.body.tasks[0].changeFile)).toBe(true);
    expect((await run({ action: "capture", lens: "security" }, lensResult())).code).toBe(1);

    const done = await run({ action: "capture", challenge: true }, { results: [{ id: "security-1", outcome: "refuted", proof: ["guarded"] }] });
    expect(done.code).toBe(0);
    expect(done.body.advisories[0]).toMatchObject({ id: "security-1", refuted: true });
  });

  it("asks for one correction when the challenger corroborates a finding", async () => {
    await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([finding({ evidence: "inferential" })]));
    const r = await run({ action: "capture", challenge: true }, { results: [{ id: "security-1", outcome: "corroborated", proof: ["holds"] }] });
    expect(r.code).toBe(2);
    expect(r.body).toMatchObject({ outcome: "correction_required", budget: 2, blockers: [expect.objectContaining({ id: "security-1" })] });
    expect(await store.openCorrection()).toMatchObject({ identity: r.body.identity, budget: 2 });
  });
});

describe("factory check confirm", () => {
  async function blocked() {
    await review("security");
    return (await run({ action: "capture", lens: "security" }, lensResult([finding()]))).body;
  }

  it("never writes the content of a sensitive file to the confirmer's files", async () => {
    await blocked();
    await writeFile(join(repo, "server.key"), "hidden-value\n");
    const t = (await run({ action: "confirm" })).body.tasks[0];
    for (const file of [t.correctionFile, t.changeFile]) {
      const text = await readFile(file, "utf8");
      expect(text).toContain("diff --git a/server.key b/server.key");
      expect(text).toContain("(content withheld from reviewers: sensitive file)");
      expect(text).not.toContain("hidden-value");
    }
  });

  it.each([
    ["the base", true],
    ["the reviewed change", false],
  ])("never writes a copy of a sensitive file that only %s had to the confirmer's files", async (_, inBase) => {
    await writeFile(join(repo, "server.key"), "hidden-value\n");
    if (inBase) {
      git("add", "server.key");
      git("commit", "-q", "-m", "key");
      await rm(join(repo, "server.key"));
    }
    await blocked();
    await rm(join(repo, "server.key"), { force: true });
    await writeFile(join(repo, "server.txt"), "hidden-value\n");
    const t = (await run({ action: "confirm" })).body.tasks[0];
    for (const file of [t.correctionFile, t.changeFile]) {
      const text = await readFile(file, "utf8");
      expect(text).toContain("diff --git a/server.txt b/server.txt");
      expect(text).toContain('that of a sensitive file, "server.key")');
      expect(text).not.toContain("hidden-value");
    }
  });

  it("never writes a copied key to the confirmer's files when the reviewed change was committed before the fix", async () => {
    await writeFile(join(repo, "server.key"), "hidden-value\n");
    git("add", "server.key");
    git("commit", "-q", "-m", "key");
    await rm(join(repo, "server.key"));
    await writeFile(join(repo, "server.txt"), "hidden-value\n");
    await blocked();
    git("add", "-A");
    git("commit", "-q", "-m", "reviewed change");
    await rm(join(repo, "server.txt"));
    const t = (await run({ action: "confirm" })).body.tasks[0];
    for (const file of [t.correctionFile, t.changeFile]) {
      const text = await readFile(file, "utf8");
      expect(text).toContain('that of a sensitive file, "server.key")');
      expect(text).not.toContain("hidden-value");
    }
  });

  it("prints a confirmer task, and a captured fix seals the corrected change", async () => {
    const first = await blocked();
    expect(first.outcome).toBe("correction_required");
    await correct();
    const task = await run({ action: "confirm" });
    expect(task.code).toBe(2);
    expect(task.body).toMatchObject({ outcome: "review_pending", stage: "confirm", capture: "factory check capture --confirm --file <result.json>" });
    const t = task.body.tasks[0];
    expect(t).toMatchObject({ agent: "check-confirmer", blockers: [expect.objectContaining({ id: "security-1" })] });
    expect(await readFile(t.correctionFile, "utf8")).toContain('+export const go = () => exec("pwd");');
    expect(await readFile(t.changeFile, "utf8")).toContain("- run.ts");

    const bad = await run({ action: "capture", confirm: true }, { results: [], on_topic: true });
    expect(bad.code).toBe(1);
    expect(await store.openCorrection()).toBeDefined();

    const done = await run({ action: "capture", confirm: true }, { results: [{ id: "security-1", outcome: "fixed", proof: ["pwd"] }], onTopic: true, offTopicPaths: [] });
    expect(done.code).toBe(0);
    expect(done.body).toMatchObject({ outcome: "approved", corrects: first.identity });
    expect((await store.seals())[0]).toMatchObject({ identity: done.body.identity, corrects: first.identity });
    expect(await store.openCorrection()).toBeUndefined();
    expect((await run({ action: "confirm" })).output).toMatch(/no correction/i);
  });

  it("stops for a decision when a blocker still fails, using up the correction", async () => {
    await blocked();
    await correct();
    await run({ action: "confirm" });
    const r = await run({ action: "capture", confirm: true }, { results: [{ id: "security-1", outcome: "still_failing", proof: [] }], onTopic: true, offTopicPaths: [] });
    expect(r.code).toBe(2);
    expect(r.body).toMatchObject({ outcome: "needs_decision", blockers: [expect.objectContaining({ id: "security-1" })] });
    expect(await store.openCorrection()).toBeUndefined();
  });

  it("refuses a confirmer result when the change moved since confirm", async () => {
    await blocked();
    await correct();
    await run({ action: "confirm" });
    await writeFile(join(repo, "run.ts"), 'import { exec } from "node:child_process";\nexport const go = () => exec("id");\n');
    const r = await run({ action: "capture", confirm: true }, { results: [], onTopic: true, offTopicPaths: [] });
    expect(r).toMatchObject({ code: 1, output: "the change moved since confirm; run factory check confirm again" });
    expect(await store.openCorrection()).toBeDefined();
  });

  it("capture needs exactly one of --lens, --challenge or --confirm", async () => {
    await review("security");
    expect((await run({ action: "capture" }, lensResult())).code).toBe(1);
    expect((await run({ action: "capture", lens: "security", challenge: true }, lensResult())).code).toBe(1);
  });

  it("removes the confirmer's task files once its result is captured", async () => {
    await blocked();
    await correct();
    const t = (await run({ action: "confirm" })).body.tasks[0];
    expect(existsSync(t.changeFile) && existsSync(t.correctionFile)).toBe(true);
    await run({ action: "capture", confirm: true }, { results: [{ id: "security-1", outcome: "fixed", proof: ["pwd"] }], onTopic: true, offTopicPaths: [] });
    expect(existsSync(t.changeFile)).toBe(false);
    expect(existsSync(t.correctionFile)).toBe(false);
  });

  it("removes the confirmer's task files when a correction goes over its budget", async () => {
    await blocked();
    await correct();
    const t = (await run({ action: "confirm" })).body.tasks[0];
    await writeFile(join(repo, "run.ts"), Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
    const over = await run({ action: "confirm" });
    expect(over.body).toMatchObject({ outcome: "needs_decision" });
    expect(over.body.message).toMatch(/over its budget/);
    expect(existsSync(t.changeFile)).toBe(false);
    expect(existsSync(t.correctionFile)).toBe(false);
  });

  it("refuses a confirmer result whose nonce is not the confirmer task's, keeping the correction open", async () => {
    await blocked();
    await correct();
    await run({ action: "confirm" });
    const r = await run({ action: "capture", confirm: true }, { results: [{ id: "security-1", outcome: "fixed", proof: [] }], onTopic: true, offTopicPaths: [], nonce: "stale" });
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/nonce mismatch/);
    expect(await store.openCorrection()).toBeDefined();
    expect(await store.seals()).toEqual([]);
  });
});

describe("capture guards", () => {
  it("refuses a challenger result before the challenge stage", async () => {
    const { body } = await review("security");
    const r = await run({ action: "capture", challenge: true }, { results: [] });
    expect(r).toMatchObject({ code: 1, output: "No challenger result is expected; capture the lens results first." });
    expect(await store.isSealed(body.identity)).toBe(false);
  });

  it("refuses a challenger result when the change moved since review, keeping the challenge open", async () => {
    await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([finding({ evidence: "inferential" })]));
    await writeFile(join(repo, "run.ts"), "export const other = 2;\n");
    const r = await run({ action: "capture", challenge: true }, { results: [{ id: "security-1", outcome: "refuted", proof: [] }] });
    expect(r).toMatchObject({ code: 1, output: "the change moved since review; run factory check review again" });
    expect(await store.pendingReview()).toMatchObject({ stage: "challenge" });
  });

  it("refuses a second capture of a lens whose complete result is already in", async () => {
    await review();
    expect((await run({ action: "capture", lens: "security" }, lensResult())).code).toBe(2);
    const again = await run({ action: "capture", lens: "security" }, lensResult());
    expect(again).toMatchObject({ code: 1, output: "The security lens result is already captured." });
    expect(await store.pendingReview()).toMatchObject({ results: [expect.objectContaining({ lens: "security" })] });
  });

  it("removes the change file when a second incomplete result stops for a decision", async () => {
    const { body } = await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([], false));
    const twice = await run({ action: "capture", lens: "security" }, lensResult([], false));
    expect(twice.body).toMatchObject({ outcome: "needs_decision" });
    expect(existsSync(body.tasks[0].changeFile)).toBe(false);
    expect(await store.pendingReview()).toBeUndefined();
  });

  it("resolves a relative --file against --cwd", async () => {
    await review("proof");
    await writeFile(join(home, "proof.json"), JSON.stringify({ ...lensResult(), nonce: nonces.get(`${repo}:proof`) }));
    const r = await run({ action: "capture", lens: "proof", file: relative(repo, join(home, "proof.json")) });
    expect(r.code).toBe(0);
    expect(r.body).toMatchObject({ outcome: "approved" });
  });

  it("refuses a missing --file with a clear message, storing nothing", async () => {
    await review("proof");
    const r = await run({ action: "capture", lens: "proof", file: join(home, "missing.json") });
    expect(r.code).toBe(1);
    expect(r.output).toContain(`The result file ${join(home, "missing.json")} does not exist; nothing was stored.`);
    expect(r.output).not.toMatch(/ENOENT/);
  });

  it("keeps a finding the challenger's result leaves out as a blocker", async () => {
    await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([finding({ evidence: "inferential" }), finding({ location: "run.ts:1", evidence: "inferential" })]));
    const r = await run({ action: "capture", challenge: true }, { results: [{ id: "security-1", outcome: "refuted", proof: ["guarded"] }] });
    expect(r.code).toBe(2);
    expect(r.body).toMatchObject({ outcome: "correction_required", blockers: [expect.objectContaining({ id: "security-2" })] });
    expect(r.body.advisories).toEqual([expect.objectContaining({ id: "security-1", refuted: true })]);
  });
});

describe("task nonces", () => {
  it("prints a different nonce in every task", async () => {
    const { body } = await review();
    const printed = body.tasks.map((t: any) => t.nonce);
    expect(printed).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(printed).size).toBe(2);
    expect(body.tasks[0].schema).toMatchObject({ required: expect.arrayContaining(["nonce"]) });
  });

  it("refuses a result without a nonce through the schema, storing nothing", async () => {
    const { body } = await review("security");
    const r = await run({ action: "capture", lens: "security" }, JSON.stringify(lensResult()));
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/does not match its schema/);
    expect(r.output).toMatch(/nonce/);
    expect(await store.pendingReview()).toMatchObject({ results: [] });
    expect(await store.isSealed(body.identity)).toBe(false);
  });

  it("refuses a result with another task's nonce, and accepts the task's own", async () => {
    const { body } = await review();
    const [security, proof] = body.tasks.map((t: any) => t.nonce);
    const wrong = await run({ action: "capture", lens: "security" }, { ...lensResult(), nonce: proof });
    expect(wrong).toMatchObject({ code: 1, output: NONCE_MISMATCH });
    expect(await store.pendingReview()).toMatchObject({ results: [] });
    const right = await run({ action: "capture", lens: "security" }, { ...lensResult(), nonce: security });
    expect(right.code).toBe(2);
    expect(right.body).toMatchObject({ outcome: "review_pending", missing: ["proof"] });
  });

  it("refuses a challenger result with a lens task's nonce", async () => {
    const { body } = await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([finding({ evidence: "inferential" })]));
    const r = await run({ action: "capture", challenge: true }, { results: [], nonce: body.tasks[0].nonce });
    expect(r).toMatchObject({ code: 1, output: NONCE_MISMATCH });
    expect(await store.pendingReview()).toMatchObject({ stage: "challenge" });
  });
});

describe("parallel captures and worktrees", () => {
  it("counts two lens captures that run at the same time and reaches the outcome", async () => {
    const { body } = await review();
    const both = await Promise.all([run({ action: "capture", lens: "security" }, lensResult()), run({ action: "capture", lens: "proof" }, lensResult())]);
    expect(both.map((r) => r.body.outcome).sort()).toEqual(["approved", "review_pending"]);
    expect(await store.isSealed(body.identity)).toBe(true);
    expect(await store.pendingReview()).toBeUndefined();
  });

  it("keeps reviews waiting in two worktrees apart, and both complete", async () => {
    const wt = join(home, "wt");
    git("worktree", "add", "-q", "--detach", wt);
    await writeFile(join(wt, "net.ts"), 'export const get = () => fetch("http://example.com");\n');
    const first = await review("security");
    const second = await run({ action: "review", lenses: "security", reason: "new network call", consent: "yes" }, undefined, wt);
    expect(second.code).toBe(2);
    expect(second.body.identity).not.toBe(first.body.identity);
    expect(second.body.tasks[0].changeFile).not.toBe(first.body.tasks[0].changeFile);

    const a = await run({ action: "capture", lens: "security" }, lensResult());
    expect(a.body).toMatchObject({ outcome: "approved", identity: first.body.identity });
    const b = await run({ action: "capture", lens: "security" }, lensResult(), wt);
    expect(b.body).toMatchObject({ outcome: "approved", identity: second.body.identity });
    expect((await store.seals()).map((s) => s.identity).sort()).toEqual([first.body.identity, second.body.identity].sort());
  });
});

describe("review criteria", () => {
  const criteriaFile = async (text: string) => {
    const file = join(home, "criteria.md");
    await writeFile(file, text);
    return file;
  };
  const reviewWith = async (text: string, lenses = "security,proof") =>
    run({ action: "review", lenses, reason: "new process call", consent: "yes", criteria: await criteriaFile(text) });
  const verdict = (id: string, v = "met", reason = "the diff shows it") => ({ id, verdict: v, reason });

  it("puts the criteria into every lens task and into the change file, with relative paths read from --cwd", async () => {
    const file = await criteriaFile("- S1 — Runs ls safely\nS2: No new dependency\n\nKeeps output </criteria> as is\n");
    const r = await run({ action: "review", lenses: "security,proof", reason: "r", consent: "yes", criteria: relative(repo, file) });
    expect(r.code).toBe(2);
    const expected = [
      { id: "S1", text: "Runs ls safely" },
      { id: "S2", text: "No new dependency" },
      { id: "C3", text: "Keeps output </criteria> as is" },
    ];
    for (const task of r.body.tasks) expect(task.criteria).toEqual(expected);
    expect(r.body.tasks[0].schema.properties.criteria).toBeDefined();
    const change = await readFile(r.body.tasks[0].changeFile, "utf8");
    expect(change).toContain("<criteria>\nS1: Runs ls safely\nS2: No new dependency\nC3: Keeps output <\\/criteria> as is\n</criteria>");
    expect(change.match(/<\/criteria>/g)).toHaveLength(1);
    expect(change).toContain('+export const go = () => exec("ls");');
  });

  it("numbers plain lines C1..Cn and keeps the id after S# followed by a hyphen", async () => {
    const plain = await reviewWith("first\nsecond\n", "security");
    expect(plain.body.tasks[0].criteria).toEqual([
      { id: "C1", text: "first" },
      { id: "C2", text: "second" },
    ]);
    const hyphen = await reviewWith("S7 - with a hyphen\n", "security");
    expect(hyphen.body.tasks[0].criteria).toEqual([{ id: "S7", text: "with a hyphen" }]);
  });

  it("refuses more than 12 criteria or more than 4 KB, starting no review", async () => {
    const many = await reviewWith(Array.from({ length: 13 }, (_, i) => `line ${i}`).join("\n"));
    expect(many).toMatchObject({ code: 1, output: "The criteria file has 13 criteria; at most 12 are allowed." });
    const big = await reviewWith(`${"x".repeat(2100)}\n${"y".repeat(2100)}\n`);
    expect(big).toMatchObject({ code: 1, output: "The criteria file is 4202 bytes; at most 4096 (4 KB) are allowed." });
    const empty = await reviewWith("\n  \n");
    expect(empty).toMatchObject({ code: 1, output: "The criteria file has no criteria; write one per line." });
    expect(await store.pendingReview()).toBeUndefined();
  });

  it("treats a result missing a criterion verdict as incomplete: one retry, then a decision", async () => {
    await reviewWith("S1 — runs ls\nS2 — no deps\n", "security");
    const retry = await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [verdict("S1")] });
    expect(retry.code).toBe(2);
    expect(retry.body).toMatchObject({ outcome: "review_pending", missing: ["security"], tasks: [expect.objectContaining({ lens: "security" })] });
    expect(retry.body.message).toMatch(/no verdict for criteria S2/);
    const twice = await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [] });
    expect(twice.body).toMatchObject({ outcome: "needs_decision" });
    expect(twice.body.message).toMatch(/no verdict for criteria S1, S2/);
  });

  it("refuses a verdict for an unknown criterion id as malformed, storing nothing", async () => {
    await reviewWith("S1 — runs ls\n", "security");
    const r = await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [verdict("S1"), verdict("S9")] });
    expect(r.code).toBe(1);
    expect(r.output).toBe("The security lens result does not match its schema; nothing was stored.\nUnknown criterion id: S9 (expected: S1).");
    expect(await store.pendingReview()).toMatchObject({ results: [], retried: [] });
  });

  it("turns a not_met verdict from any lens into a deterministic blocker, even when another lens says met", async () => {
    await reviewWith("S1 — Runs ls safely\n");
    await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [verdict("S1")] });
    const r = await run({ action: "capture", lens: "proof" }, { ...lensResult(), criteria: [verdict("S1", "not_met", "no test pins it")] });
    expect(r.code).toBe(2);
    expect(r.body.outcome).toBe("correction_required");
    expect(r.body.blockers).toEqual([
      {
        id: "proof-1",
        lens: "proof",
        location: "criterion S1",
        severity: "blocker",
        claim: "Criterion S1 not met: no test pins it",
        evidence: "deterministic",
        cause: "introduced",
        proof: ["Runs ls safely", "no test pins it"],
      },
    ]);
    expect(r.body.criteria).toEqual([{ id: "S1", text: "Runs ls safely", verdicts: { security: "met", proof: "not_met" } }]);
  });

  it("approves when every criterion is met and lists the criteria in the outcome", async () => {
    await reviewWith("S1 — Runs ls safely\nS2 — No new dependency\n");
    await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [verdict("S1"), verdict("S2")] });
    const r = await run({ action: "capture", lens: "proof" }, { ...lensResult(), criteria: [verdict("S2"), verdict("S1")] });
    expect(r.code).toBe(0);
    expect(r.body).toMatchObject({ outcome: "approved", blockers: [], advisories: [] });
    expect(r.body.criteria).toEqual([
      { id: "S1", text: "Runs ls safely", verdicts: { security: "met", proof: "met" } },
      { id: "S2", text: "No new dependency", verdicts: { security: "met", proof: "met" } },
    ]);
  });

  it("turns a criterion every lens left unproven into an advisory", async () => {
    await reviewWith("S1 — Runs ls safely\n");
    await run({ action: "capture", lens: "security" }, { ...lensResult(), criteria: [verdict("S1", "unproven", "no caller shown")] });
    const r = await run({ action: "capture", lens: "proof" }, { ...lensResult(), criteria: [verdict("S1", "unproven", "no test")] });
    expect(r.code).toBe(0);
    expect(r.body.outcome).toBe("approved");
    expect(r.body.advisories).toEqual([
      expect.objectContaining({ id: "criterion-S1", location: "criterion S1", severity: "warning", claim: "Criterion S1 unproven: security: no caller shown; proof: no test" }),
    ]);
  });

  it("keeps tasks and outcomes free of criteria without --criteria", async () => {
    const { body } = await review("security");
    expect("criteria" in body.tasks[0]).toBe(false);
    expect(await readFile(body.tasks[0].changeFile, "utf8")).not.toContain("<criteria>");
    const r = await run({ action: "capture", lens: "security" }, lensResult());
    expect(r.code).toBe(0);
    expect("criteria" in r.body).toBe(false);
  });
});

describe("failures keep what they should", () => {
  async function blocked() {
    await review("security");
    return (await run({ action: "capture", lens: "security" }, lensResult([finding()]))).body;
  }
  const fixed = { results: [{ id: "security-1", outcome: "fixed", proof: ["pwd"] }], onTopic: true, offTopicPaths: [] };

  it("keeps the correction when the seal fails during the confirmer capture, so the capture can be retried", async () => {
    await blocked();
    await correct();
    await run({ action: "confirm" });
    // A directory where the seal file should be makes the append fail.
    await mkdir(join(store.dir, "seals.jsonl"), { recursive: true });
    const failed = await run({ action: "capture", confirm: true }, fixed);
    expect(failed.code).toBe(1);
    expect(await store.openCorrection()).toMatchObject({ confirming: expect.any(String) });
    await rm(join(store.dir, "seals.jsonl"), { recursive: true });
    const again = await run({ action: "capture", confirm: true }, fixed);
    expect(again.body).toMatchObject({ outcome: "approved" });
    expect(await store.seals()).toHaveLength(1);
    expect(await store.openCorrection()).toBeUndefined();
  });

  it("keeps the review waiting when the open correction cannot be written", async () => {
    await review("security");
    // A directory where open.json should be makes the write fail.
    await mkdir(join(store.worktreeDir, "open.json"), { recursive: true });
    const failed = await run({ action: "capture", lens: "security" }, lensResult([finding()]));
    expect(failed.code).toBe(1);
    // The review is still waiting, so the same result can be captured again once the write works.
    expect(await store.pendingReview()).toMatchObject({ stage: "lenses" });
    expect(await store.seals()).toEqual([]);
    await rm(join(store.worktreeDir, "open.json"), { recursive: true });
    const again = await run({ action: "capture", lens: "security" }, lensResult([finding()]));
    expect(again.body).toMatchObject({ outcome: "correction_required" });
    expect(await store.openCorrection()).toBeDefined();
  });

  it("refuses the old nonce of a lens after its retry was issued", async () => {
    await review("security");
    const old = nonces.get(`${repo}:security`);
    const partial = await run({ action: "capture", lens: "security" }, lensResult([], false));
    expect(partial.body).toMatchObject({ outcome: "review_pending" });
    expect(nonces.get(`${repo}:security`)).not.toBe(old);
    const stale = await run({ action: "capture", lens: "security" }, { ...lensResult(), nonce: old });
    expect(stale.code).toBe(1);
    expect(stale.output).toMatch(/nonce mismatch/);
    expect(await store.seals()).toEqual([]);
    expect((await run({ action: "capture", lens: "security" }, lensResult())).body).toMatchObject({ outcome: "approved" });
  });
});

describe("review state left by an older version", () => {
  it("says so when capture finds no review but the shared pending.json is there", async () => {
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "pending.json"), "{}");
    const r = await run({ action: "capture", lens: "security" }, lensResult());
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/There is no review waiting; run factory check review first\. An older version left pending\.json in .*not read any more/);
    expect(await readFile(join(store.dir, "pending.json"), "utf8")).toBe("{}");
  });

  it("says so when confirm finds no correction but the shared open.json is there", async () => {
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "open.json"), "{}");
    const r = await run({ action: "confirm" });
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/There is no correction waiting; run factory check review first\. An older version left open\.json in /);
  });

  it("says so when capture --confirm finds no confirmation but the shared open.json is there", async () => {
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "open.json"), "{}");
    const r = await run({ action: "capture", confirm: true }, { results: [], onTopic: true, offTopicPaths: [] });
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/No confirmer result is expected; run factory check confirm first\. An older version left open\.json in /);
  });

  it("does not blame the older files when a live correction is just not confirming yet", async () => {
    await review("security");
    await run({ action: "capture", lens: "security" }, lensResult([finding()]));
    await mkdir(store.dir, { recursive: true });
    await writeFile(join(store.dir, "open.json"), "{}");
    await writeFile(join(store.dir, "pending.json"), "{}");
    const r = await run({ action: "capture", confirm: true }, { results: [], onTopic: true, offTopicPaths: [] });
    expect(r).toMatchObject({ code: 1, output: "No confirmer result is expected; run factory check confirm first." });
  });

  it("keeps the plain message when there is no older state", async () => {
    const r = await run({ action: "confirm" });
    expect(r).toMatchObject({ code: 1, output: "There is no correction waiting; run factory check review first." });
  });
});
