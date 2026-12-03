import { readFile, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { AgentFailure, type Workspace } from "../../src/application/ports.ts";
import type { ProcessRunner } from "../../src/adapters/commandRunner.ts";
import { lessonsSchema, specSchema, verdictSchema } from "../../src/adapters/claudeAgents.ts";
import { CodexLessonWriter, CodexReviewer, CodexSpecWriter, codexExecArgs } from "../../src/adapters/codexAgents.ts";
import { SYSTEM_LESSON_WRITER, SYSTEM_REVIEWER, SYSTEM_SPEC_WRITER, specWriterPrompt } from "../../src/adapters/prompts.ts";
import type { Spec, Task } from "../../src/domain/types.ts";

const task: Task = { id: "issue-7", source: "github-issue", externalId: 7, title: "Add a logout button", body: "Users cannot log out.", url: "" };
const spec: Spec = { title: "Logout", markdown: "# Logout", acceptanceCriteria: ["a logout button"], riskNotes: [] };
const ws: Workspace = { path: "D:/work/shop-issue-7", branch: "factory/issue-7", baseRef: "main" };
const ctx = { brain: ["README.md"], readRoots: [] };
const VERDICT = { summary: "looks fine", findings: [{ severity: "minor", file: "src/a.ts", message: "rename x" }] };

interface Call {
  command: string;
  args: string[];
  input?: string;
  schema: unknown;
  folder: string;
}

/** A fake `codex`: records each call and writes the given answers into the -o file, one per call. */
function fakeCodex(answers: (string | { code: number; stderr: string })[]) {
  const calls: Call[] = [];
  const run: ProcessRunner = async (command, args, options) => {
    const answerFile = args[args.indexOf("-o") + 1]!;
    const schemaFile = args[args.indexOf("--output-schema") + 1]!;
    calls.push({ command, args, input: options.input, schema: JSON.parse(await readFile(schemaFile, "utf8")), folder: dirname(answerFile) });
    const answer = answers[calls.length - 1] ?? answers[answers.length - 1]!;
    if (typeof answer !== "string") return { code: answer.code, stdout: "", stderr: answer.stderr };
    await writeFile(answerFile, answer);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

/** What the config sets on a codex role that accepted unconfined reads. */
const OPT = { allowUnconfinedReads: true };

const gone = (path: string) => stat(path).then(() => false, () => true);

describe("CodexReviewer", () => {
  it("runs codex exec read-only in the worktree, with the schema, the answer file, the model and the prompt on stdin", async () => {
    const codex = fakeCodex([JSON.stringify(VERDICT)]);
    await new CodexReviewer("security", { ...OPT, model: "gpt-5.5" }, ctx, codex.run).review({ task, spec, patch: "diff --git a b" }, ws);
    const [call] = codex.calls;
    const schemaFile = call!.args[call!.args.indexOf("--output-schema") + 1]!;
    const answerFile = call!.args[call!.args.indexOf("-o") + 1]!;
    expect(call!.command).toBe("codex");
    expect(call!.args).toEqual([
      "exec",
      // The user's own ~/.codex/config.toml (model, profiles, MCP servers) must not change what the factory runs.
      "--ignore-user-config",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-C",
      ws.path,
      "--output-schema",
      schemaFile,
      "-o",
      answerFile,
      "-m",
      "gpt-5.5",
      "-",
    ]);
    expect(dirname(schemaFile)).toBe(dirname(answerFile));
    expect(call!.input).toContain(SYSTEM_REVIEWER.trim());
    expect(call!.input).toContain("diff --git a b");
    expect(call!.input).toContain("Add a logout button");
    expect(call!.schema).toMatchObject({ type: "object", required: ["summary", "findings"] });
  });

  it("leaves the model to codex when none is set", async () => {
    const codex = fakeCodex([JSON.stringify(VERDICT)]);
    const r = await new CodexReviewer("ux", OPT, ctx, codex.run).review({ task, spec, patch: "" }, ws);
    expect(codex.calls[0]!.args).not.toContain("-m");
    expect(codex.calls[0]!.args.at(-1)).toBe("-");
    expect(r.model).toBe("codex");
  });

  it("returns the answer in the same verdict shape as the Claude reviewer, tagged with its lens", async () => {
    const codex = fakeCodex([JSON.stringify(VERDICT)]);
    const r = await new CodexReviewer("code", { ...OPT, model: "gpt-5.5" }, ctx, codex.run).review({ task, spec, patch: "" }, ws);
    expect(r).toEqual({ output: { ...VERDICT, lens: "code" }, costUsd: 0, model: "codex/gpt-5.5" });
  });

  it("retries a malformed answer once and uses the second answer", async () => {
    const codex = fakeCodex(["not json", JSON.stringify(VERDICT)]);
    const r = await new CodexReviewer("ui", OPT, ctx, codex.run).review({ task, spec, patch: "" }, ws);
    expect(codex.calls).toHaveLength(2);
    expect(r.output.summary).toBe("looks fine");
  });

  it("fails as an agent failure after a second malformed answer", async () => {
    const codex = fakeCodex(["not json", JSON.stringify({ summary: "no findings field" })]);
    const error = await new CodexReviewer("ui", OPT, ctx, codex.run).review({ task, spec, patch: "" }, ws).catch((e: unknown) => e);
    expect(codex.calls).toHaveLength(2);
    expect(error).toBeInstanceOf(AgentFailure);
    expect((error as AgentFailure).message).toMatch(/^codex returned an invalid answer twice: /);
    expect((error as AgentFailure).costUsd).toBe(0);
  });

  it("fails on a non-zero exit with the tail of stderr, without a retry", async () => {
    const codex = fakeCodex([{ code: 2, stderr: `${"noise ".repeat(1000)}\nerror: model not available\n` }]);
    const error = await new CodexReviewer("security", OPT, ctx, codex.run).review({ task, spec, patch: "" }, ws).catch((e: unknown) => e);
    expect(codex.calls).toHaveLength(1);
    expect(error).toBeInstanceOf(AgentFailure);
    const message = (error as Error).message;
    expect(message).toMatch(/^codex exec exited with code 2: /);
    expect(message).toContain("error: model not available");
    expect(message.length).toBeLessThan(1200);
  });

  it("removes its temporary schema and answer files, after a success and after a failure", async () => {
    const ok = fakeCodex([JSON.stringify(VERDICT)]);
    await new CodexReviewer("security", OPT, ctx, ok.run).review({ task, spec, patch: "" }, ws);
    expect(await gone(ok.calls[0]!.folder)).toBe(true);

    const bad = fakeCodex([{ code: 1, stderr: "boom" }]);
    await new CodexReviewer("security", OPT, ctx, bad.run).review({ task, spec, patch: "" }, ws).catch(() => {});
    expect(await gone(bad.calls[0]!.folder)).toBe(true);
  });
});

describe("CodexLessonWriter", () => {
  it("runs read-only in its own temporary folder, not in any repository, and validates the lessons", async () => {
    const lessons = { lessons: [{ title: "t", problem: "p", fix: "f", stack: "node", tags: ["x"] }] };
    const codex = fakeCodex([JSON.stringify(lessons)]);
    const r = await new CodexLessonWriter(OPT, codex.run).write({ task, spec, failures: ["tests failed"], stack: "node" });
    const call = codex.calls[0]!;
    expect(call.args.slice(0, 7)).toEqual(["exec", "--ignore-user-config", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "-C"]);
    expect(call.args[7]).toBe(call.folder);
    expect(call.input).toContain(SYSTEM_LESSON_WRITER.trim());
    expect(call.input).toContain("tests failed");
    expect(r).toEqual({ output: lessons, costUsd: 0, model: "codex" });
    expect(await gone(call.folder)).toBe(true);
  });
});

describe("codex failures", () => {
  const failing = (error: Error): ProcessRunner => async () => {
    throw error;
  };

  it("turns a timeout into an AgentFailure with no cost and cleans up", async () => {
    const error = await new CodexReviewer("security", OPT, ctx, failing(new Error("codex was stopped after at most 1800000 ms"))).review({ task, spec, patch: "" }, ws).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentFailure);
    expect((error as AgentFailure).message).toBe("codex could not run: codex was stopped after at most 1800000 ms");
    expect((error as AgentFailure).costUsd).toBe(0);
  });

  it("turns a spawn failure, and a path cmd.exe refuses, into an AgentFailure", async () => {
    for (const message of ["spawn codex ENOENT", 'cannot pass "a%b" safely through cmd.exe; run the command by hand']) {
      const error = await new CodexLessonWriter(OPT, failing(new Error(message))).write({ task, spec, failures: [], stack: "node" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentFailure);
      expect((error as AgentFailure).message).toBe(`codex could not run: ${message}`);
    }
  });
});

describe("codex settings", () => {
  it("passes effort as a reasoning-effort override before the stdin marker, and nothing without one", async () => {
    const codex = fakeCodex([JSON.stringify(VERDICT)]);
    await new CodexReviewer("code", { ...OPT, model: "gpt-5.5", effort: "xhigh" }, ctx, codex.run).review({ task, spec, patch: "" }, ws);
    const args = codex.calls[0]!.args;
    expect(args.slice(-4)).toEqual(["gpt-5.5", "-c", "model_reasoning_effort=xhigh", "-"]);
    const plain = fakeCodex([JSON.stringify(VERDICT)]);
    await new CodexReviewer("code", OPT, ctx, plain.run).review({ task, spec, patch: "" }, ws);
    expect(plain.calls[0]!.args).not.toContain("-c");
  });
});

/** The structured-output rules OpenAI enforces: every property required, no extra properties, on every object. */
function strictViolations(node: unknown, path = "$"): string[] {
  if (Array.isArray(node)) return node.flatMap((n, i) => strictViolations(n, `${path}[${i}]`));
  if (typeof node !== "object" || node === null) return [];
  const o = node as Record<string, unknown>;
  const found: string[] = [];
  if (o.type === "object") {
    const props = Object.keys((o.properties as object | undefined) ?? {});
    if (o.additionalProperties !== false) found.push(`${path}: additionalProperties is not false`);
    const required = (o.required as string[] | undefined) ?? [];
    for (const p of props) if (!required.includes(p)) found.push(`${path}: ${p} is not required`);
  }
  for (const [k, v] of Object.entries(o)) found.push(...strictViolations(v, `${path}.${k}`));
  return found;
}

describe("the answer schemas", () => {
  for (const [name, schema] of [["verdict", verdictSchema], ["lessons", lessonsSchema]] as const) {
    it(`the ${name} schema follows the strict structured-output rules`, () => {
      expect(strictViolations(z.toJSONSchema(schema, { target: "draft-7" }))).toEqual([]);
    });
  }

  it("the strict check catches an optional property and an open object", () => {
    const loose = z.toJSONSchema(z.object({ a: z.string(), b: z.string().optional() }).passthrough(), { target: "draft-7" });
    expect(strictViolations(loose).length).toBeGreaterThan(0);
  });
});

/** Whether a usable codex is installed; the smoke test below never starts a session, so it never calls a model. */
const help = (() => {
  const r = spawnSync("codex", ["exec", "--help"], { encoding: "utf8", shell: process.platform === "win32", timeout: 30_000 });
  return r.status === 0 ? r.stdout : undefined;
})();

describe.skipIf(help === undefined)("the real codex CLI contract (reads `codex exec --help` only)", () => {
  it("lists every flag the factory passes", () => {
    const args = codexExecArgs({ workspace: "w", schemaFile: "s", answerFile: "a", model: "m", effort: "high" });
    const flags = [...new Set(args.filter((a) => a.startsWith("-") && a !== "-"))];
    expect(flags.length).toBeGreaterThan(6);
    const missing = flags.filter((flag) => !new RegExp(String.raw`(^|[\s,])${flag}(?=[\s,=<]|$)`, "m").test(help!));
    expect(missing).toEqual([]);
  });

  it("accepts the sandbox value the factory uses", () => {
    expect(help).toMatch(/--sandbox[\s\S]*?possible values: [^\]]*\bread-only\b/);
  });
});

describe("codex without the unconfined-reads opt-in", () => {
  it("fails as an AgentFailure before starting any codex process", async () => {
    const codex = fakeCodex([JSON.stringify(VERDICT)]);
    const review = await new CodexReviewer("security", { model: "gpt-5.5" }, ctx, codex.run).review({ task, spec, patch: "" }, ws).catch((e: unknown) => e);
    const lesson = await new CodexLessonWriter({ allowUnconfinedReads: false }, codex.run).write({ task, spec, failures: [], stack: "node" }).catch((e: unknown) => e);
    for (const error of [review, lesson]) {
      expect(error).toBeInstanceOf(AgentFailure);
      expect((error as AgentFailure).message).toMatch(/allowUnconfinedReads/);
      expect((error as AgentFailure).costUsd).toBe(0);
    }
    expect(codex.calls).toHaveLength(0);
  });
});

describe("CodexSpecWriter", () => {
  it("returns the validated spec from codex run read-only in the worktree, with the spec prompt on stdin", async () => {
    const codex = fakeCodex([JSON.stringify(spec)]);
    const r = await new CodexSpecWriter(OPT, ctx, codex.run).write(task, ws, []);
    expect(r.output).toEqual(spec);
    expect(r.costUsd).toBe(0);
    const [call] = codex.calls;
    expect(call!.args[call!.args.indexOf("-C") + 1]).toBe(ws.path);
    expect(call!.args[call!.args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(call!.schema).toEqual(z.toJSONSchema(specSchema, { target: "draft-7" }));
    expect(call!.input).toBe(`${SYSTEM_SPEC_WRITER.trim()}

${specWriterPrompt(task, ctx.brain, [])}`);
  });

  it("asks once more after an invalid answer, then fails after two", async () => {
    const retried = fakeCodex(["{}", JSON.stringify(spec)]);
    expect((await new CodexSpecWriter(OPT, ctx, retried.run).write(task, ws)).output).toEqual(spec);
    expect(retried.calls).toHaveLength(2);
    const bad = fakeCodex(["{}"]);
    await expect(new CodexSpecWriter(OPT, ctx, bad.run).write(task, ws)).rejects.toThrow(AgentFailure);
    expect(bad.calls).toHaveLength(2);
  });

  it("refuses to start without the unconfined-reads opt-in", async () => {
    const codex = fakeCodex([JSON.stringify(spec)]);
    await expect(new CodexSpecWriter({}, ctx, codex.run).write(task, ws)).rejects.toThrow(AgentFailure);
    expect(codex.calls).toHaveLength(0);
  });
});
