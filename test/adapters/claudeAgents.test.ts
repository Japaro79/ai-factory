import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const sdk = vi.hoisted(() => ({ messages: [] as unknown[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () =>
    (async function* () {
      for (const m of sdk.messages) yield m;
    })(),
}));

import { runAgent } from "../../src/adapters/claudeAgents.ts";
import { AgentFailure } from "../../src/application/ports.ts";

const schema = z.object({ ok: z.boolean() });

const run = () =>
  runAgent({
    prompt: "p",
    systemAppend: "s",
    cwd: process.cwd(),
    settings: { model: "m", effort: "low", maxTurns: 1 },
    allowedTools: [],
    readRoots: [],
    schema,
  });

const result = (extra: Record<string, unknown>) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.25,
  ...extra,
});

const failure = async (): Promise<AgentFailure> => {
  const error = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AgentFailure);
  return error as AgentFailure;
};

describe("runAgent", () => {
  beforeEach(() => {
    sdk.messages = [];
  });

  it("fails with the API status and the provider text when the result is an error", async () => {
    sdk.messages = [result({ is_error: true, api_error_status: 429, result: "You have hit your usage limit." })];
    const error = await failure();
    expect(error.message).toBe("agent ended on an API error (status 429): You have hit your usage limit.");
    expect(error.costUsd).toBe(0.25);
  });

  it("names the API error without a status when none is given", async () => {
    sdk.messages = [result({ is_error: true, result: "Something\n  went   wrong" })];
    const error = await failure();
    expect(error.message).toBe("agent ended on an API error: Something went wrong");
    expect(error.costUsd).toBe(0.25);
  });

  it("bounds the provider text", async () => {
    sdk.messages = [result({ is_error: true, api_error_status: 500, result: "x".repeat(5000) })];
    const error = await failure();
    expect(error.message.startsWith("agent ended on an API error (status 500): xxx")).toBe(true);
    expect(error.message.length).toBeLessThan(400);
  });

  it("keeps the invalid output message for a success result without structured output", async () => {
    sdk.messages = [result({ result: "done" })];
    const error = await failure();
    expect(error.message).toContain("agent returned invalid output");
    expect(error.costUsd).toBe(0.25);
  });

  it("returns a valid structured output with its cost", async () => {
    sdk.messages = [result({ result: "done", structured_output: { ok: true } })];
    await expect(run()).resolves.toEqual({ output: { ok: true }, costUsd: 0.25, model: "m" });
  });
});
