import { describe, expect, it } from "vitest";
import { phaseRequest } from "../../src/adapters/pipelinePhaseRunner.ts";
import { resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import type { AuditEvent, PhaseStateStore, PhaseTaskRunner } from "../../src/application/ports.ts";
import { phasesCommand, type PhasesCommandDeps } from "../../src/commands/phases.ts";
import type { PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const record: PlanRecord = approve({
  id: "p-shop",
  idea: "a shop",
  platform: "pc",
  status: "draft",
  versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: ["a"] }] }), request: "a shop", createdAt: NOW.toISOString() }],
});
const opened = (level: "low" | "high"): TaskOutcome => ({
  status: "pr-opened",
  prUrl: "https://github.com/acme/shop/pull/1",
  headSha: "abc1234",
  approved: true,
  risk: { level, reasons: level === "high" ? ["touches auth", "escalated: sends text to an external service"] : [] },
  rounds: 1,
  costUsd: 1,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
});

function setup(outcomes: TaskOutcome[]) {
  let state: PhaseRunState | undefined;
  const store: PhaseStateStore = { load: async () => state, save: async (_r, s) => void (state = structuredClone(s)) };
  const ran: Array<Parameters<PhaseTaskRunner["run"]>[0]> = [];
  const tasks: PhaseTaskRunner = { run: async (p) => (ran.push(p), outcomes[ran.length - 1]!) };
  const events: AuditEvent[] = [];
  const deps: PhasesCommandDeps = {
    repoPath: "/repo/shop",
    store,
    tasks,
    merger: { merge: async () => {} },
    audit: { record: async (e) => void events.push(e) },
    now: () => NOW,
    plans: { save: async () => {}, load: async () => record, list: async () => [record] },
    readAppPlanId: async () => "p-shop",
  };
  return { deps, ran, events, get state() { return state; } };
}

describe("a waiting phase's causes and the owner's answer", () => {
  it("stores each cause of a stop apart, and the next run after a retry sends the answer and those causes", async () => {
    const t = setup([opened("high"), opened("low")]);
    await runPhases({ record }, t.deps);
    expect(t.state!.phases[0]!.reasons).toEqual(["high risk: touches auth", "high risk: escalated: sends text to an external service"]);
    expect(t.ran[0]).not.toHaveProperty("answer");

    await resolvePhase("/repo/shop", "p1", "retry", t.deps, "Use the official API with my key.");
    expect(t.events.at(-1)).toMatchObject({ step: "phase:resolved", detail: { decision: "retry", answer: "Use the official API with my key." } });
    const result = await runPhases({ record }, t.deps);
    expect(t.ran[1]!.answer).toEqual({ text: "Use the official API with my key.", reasons: ["high risk: touches auth", "high risk: escalated: sends text to an external service"] });
    expect(result.status).toBe("done");
    expect(t.state!.phases[0]!.reasons).toBeUndefined();
  });

  it("marks an interrupted phase with its cause in the list too", async () => {
    const t = setup([]);
    await t.deps.store.save("/repo/shop", { planId: "p-shop", planVersion: 1, phases: [{ id: "p1", title: "One", status: "running", updatedAt: NOW.toISOString() }] });
    await runPhases({ record }, t.deps);
    expect(t.state!.phases[0]!.reasons).toEqual(["interrupted: a previous run did not finish this phase"]);
  });

  it("puts the causes and the owner's answer in the phase request, after the goal and tasks", () => {
    const text = phaseRequest({ id: "p1", title: "One", goal: "g1", tasks: ["a"], answer: { text: "Use the official API.", reasons: ["high risk: escalated: external service"] } });
    expect(text).toBe(
      [
        "Phase p1: One",
        "",
        "Goal: g1",
        "",
        "Tasks:",
        "- a",
        "",
        "A previous run of this phase stopped for the owner because:",
        "- high risk: escalated: external service",
        "",
        "The owner's answer (follow it; where it differs from the plan, it wins):",
        "Use the official API.",
      ].join("\n"),
    );
  });

  it("phases resolve --answer stores the answer with retry, and refuses it with merged or skip", async () => {
    const t = setup([opened("high")]);
    await runPhases({ record }, t.deps);
    const bad = await phasesCommand({ action: "resolve", phase: "p1", decision: "skip", answer: "no", json: false }, t.deps);
    expect([bad.code, bad.stderr, bad.output]).toEqual([1, true, "An answer goes only with retry, not with skip."]);
    expect(t.state!.phases[0]!.status).toBe("waiting-human");
    const ok = await phasesCommand({ action: "resolve", phase: "p1", decision: "retry", answer: "Use the official API.", json: false }, t.deps);
    expect(ok.code).toBe(0);
    expect(t.state!.phases[0]!.answer?.text).toBe("Use the official API.");
  });
});
