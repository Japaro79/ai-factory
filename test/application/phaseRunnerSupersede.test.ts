import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonPhaseStateStore } from "../../src/adapters/phaseStateStore.ts";
import { resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, Merger } from "../../src/application/ports.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const record: PlanRecord = approve({
  id: "p-sup",
  idea: "an app",
  platform: "pc",
  status: "draft",
  versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: ["a"] }] }), request: "x", createdAt: NOW.toISOString() }],
});
const A = "https://github.com/acme/tr/pull/1";
const B = "https://github.com/acme/tr/pull/2";
const pr = (prUrl: string, risk: "low" | "high"): TaskOutcome => ({
  status: "pr-opened",
  prUrl,
  headSha: "abc1234",
  approved: true,
  risk: { level: risk, reasons: risk === "low" ? [] : ["touches auth"] },
  rounds: 1,
  costUsd: 1,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
});
const failed: TaskOutcome = { status: "failed", reason: "boom", costUsd: 1 };

let repo: string;
beforeEach(async () => void (repo = await mkdtemp(join(tmpdir(), "factory-run-sup-"))));
afterEach(async () => rm(repo, { recursive: true, force: true }));

/** Runs the phase once per outcome, in order, with a merger whose `close` is `close`; returns the pieces to assert on. */
const setup = (outcomes: TaskOutcome[], close?: (url: string, comment: string) => Promise<void>) => {
  const store = new JsonPhaseStateStore();
  const events: AuditEvent[] = [];
  const closed: Array<[string, string]> = [];
  const merger: Merger = { merge: async () => undefined };
  if (close) merger.close = async (url, comment) => (closed.push([url, comment]), close(url, comment));
  const queue = [...outcomes];
  const deps = {
    tasks: { run: async () => queue.shift()! },
    merger,
    store,
    audit: { record: async (e: AuditEvent) => void events.push(e) },
    repoPath: repo,
    now: () => NOW,
  };
  return { store, events, closed, deps };
};

describe("a retried phase closes the pull request of its previous attempt", () => {
  it("closes A once with a comment naming B, audits it and forgets A", async () => {
    const t = setup([pr(A, "high"), pr(B, "low")], async () => undefined);
    await runPhases({ record }, t.deps);
    expect(t.closed).toEqual([]);
    await resolvePhase(repo, "p1", "retry", t.deps);
    expect((await t.store.load(repo))!.phases[0]).toMatchObject({ status: "pending", supersededPrUrl: A });
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("done");
    expect(t.closed).toEqual([[A, `Superseded by ${B}.`]]);
    expect(t.events.find((e) => e.step === "phase:superseded")).toMatchObject({ taskId: "phase-p-sup-p1", outcome: "ok", detail: { closed: A, by: B } });
    const stored = (await t.store.load(repo))!.phases[0]!;
    expect(stored).toMatchObject({ status: "merged", prUrl: B });
    expect(stored.supersededPrUrl).toBeUndefined();
  });

  it("audits an error and leaves the run result unchanged when closing throws", async () => {
    const t = setup([pr(A, "high"), pr(B, "low")], async () => Promise.reject(new Error("gh pr close failed")));
    await runPhases({ record }, t.deps);
    await resolvePhase(repo, "p1", "retry", t.deps);
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("done");
    expect(result.state.phases[0]).toMatchObject({ status: "merged", prUrl: B });
    expect(t.events.find((e) => e.step === "phase:superseded")).toMatchObject({ outcome: "error", detail: { closed: A, by: B, error: "gh pr close failed" } });
  });

  it.each(["merged", "skip"] as const)("closes nothing when the phase is resolved as %s", async (decision) => {
    const t = setup([pr(A, "high")], async () => undefined);
    await runPhases({ record }, t.deps);
    await resolvePhase(repo, "p1", decision, t.deps);
    expect(t.closed).toEqual([]);
    expect((await t.store.load(repo))!.phases[0]!.supersededPrUrl).toBeUndefined();
  });

  it("does not close when the retry opens no pull request, and keeps A for the next attempt", async () => {
    const t = setup([pr(A, "high"), failed, pr(B, "low")], async () => undefined);
    await runPhases({ record }, t.deps);
    await resolvePhase(repo, "p1", "retry", t.deps);
    await runPhases({ record }, t.deps);
    expect(t.closed).toEqual([]);
    expect((await t.store.load(repo))!.phases[0]).toMatchObject({ status: "waiting-human", supersededPrUrl: A });
    await resolvePhase(repo, "p1", "retry", t.deps);
    expect((await t.store.load(repo))!.phases[0]).toMatchObject({ status: "pending", supersededPrUrl: A });
    await runPhases({ record }, t.deps);
    expect(t.closed).toEqual([[A, `Superseded by ${B}.`]]);
  });

  it("does not close when the new pull request is the same one", async () => {
    const t = setup([pr(A, "high"), pr(A, "low")], async () => undefined);
    await runPhases({ record }, t.deps);
    await resolvePhase(repo, "p1", "retry", t.deps);
    await runPhases({ record }, t.deps);
    expect(t.closed).toEqual([]);
    expect((await t.store.load(repo))!.phases[0]!.supersededPrUrl).toBeUndefined();
  });

  it("works with a merger that cannot close", async () => {
    const t = setup([pr(A, "high"), pr(B, "low")]);
    await runPhases({ record }, t.deps);
    await resolvePhase(repo, "p1", "retry", t.deps);
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("done");
    expect(t.events.some((e) => e.step === "phase:superseded")).toBe(false);
  });
});
