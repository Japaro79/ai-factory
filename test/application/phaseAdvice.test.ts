import { describe, expect, it } from "vitest";
import { advisePhase, resolvePhase, runPhases } from "../../src/application/phaseRunner.ts";
import { AgentFailure, LockTimeoutError, type AuditEvent, type PhaseAdvisor, type PhaseStateStore, type PlanStore } from "../../src/application/ports.ts";
import { adviceProblem, type AdviceDecision, type PhaseRunState } from "../../src/domain/phases.ts";
import { approve, type PlanRecord } from "../../src/domain/plan.ts";
import { REVIEW_LENSES, type TaskOutcome } from "../../src/domain/types.ts";
import { plan } from "../domain/planFixture.ts";

const NOW = new Date("2030-01-01T00:00:00.000Z");
const record: PlanRecord = approve({
  id: "p-tr",
  idea: "un traductor en pantalla",
  platform: "pc",
  status: "draft",
  versions: [{ version: 1, plan: plan({ phases: [{ id: "p1", title: "One", goal: "g1", tasks: ["a"] }, { id: "p2", title: "Two", goal: "g2", tasks: [] }] }), request: "x", createdAt: NOW.toISOString() }],
});

type Opened = Extract<TaskOutcome, { status: "pr-opened" }>;
const opened = (level: "low" | "high"): Opened => ({
  status: "pr-opened",
  prUrl: "https://github.com/acme/tr/pull/1",
  headSha: "abc1234",
  approved: true,
  risk: { level, reasons: level === "high" ? ["adds dependencies", "uses an external service"] : [] },
  rounds: 1,
  costUsd: 2,
  checksPassed: true,
  verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })),
  missingLenses: [],
});

const DECISIONS: AdviceDecision[] = [
  {
    question: "¿Qué traductor usar?",
    options: [
      { label: "transformers.js con Opus-MT", tradeoffs: "local y sin conexión; descarga el modelo", why: "cumple «sin servicios externos»" },
      { label: "Bergamot", tradeoffs: "local; paquete sin cambios desde 2022", why: "funciona, pero está abandonado" },
    ],
    recommended: 0,
  },
];

class FakeAdvisor implements PhaseAdvisor {
  calls: Parameters<PhaseAdvisor["advise"]>[0][] = [];
  constructor(private readonly reply: (() => Promise<{ decisions: AdviceDecision[] }>) | Error) {}
  async advise(input: Parameters<PhaseAdvisor["advise"]>[0]) {
    this.calls.push(input);
    if (this.reply instanceof Error) throw this.reply;
    return { output: await this.reply(), costUsd: 0.12, model: "m-advice" };
  }
}
class MemStore implements PhaseStateStore {
  state?: PhaseRunState;
  async load() {
    return this.state;
  }
  async save(_repo: string, s: PhaseRunState) {
    this.state = structuredClone(s);
  }
}
const plans: PlanStore = { save: async () => undefined, load: async (id) => (id === record.id ? record : undefined), list: async () => [record] };

const setup = (outcomes: TaskOutcome[], advisor?: PhaseAdvisor) => {
  const store = new MemStore();
  const events: AuditEvent[] = [];
  let i = 0;
  const deps = {
    tasks: { run: async () => outcomes[i++]! },
    merger: { merge: async () => undefined },
    store,
    audit: { record: async (e: AuditEvent) => void events.push(e) },
    repoPath: "/repo/tr",
    now: () => NOW,
    ...(advisor ? { advisor } : {}),
  };
  return { store, events, deps };
};

describe("advice for a waiting phase", () => {
  it("asks the advisor once with the causes, the idea and the phase, and stores the advice with its cost", async () => {
    const advisor = new FakeAdvisor(async () => ({ decisions: DECISIONS }));
    const t = setup([opened("high")], advisor);
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(advisor.calls).toEqual([
      { idea: "un traductor en pantalla", phase: { id: "p1", title: "One", goal: "g1", tasks: ["a"] }, reasons: ["high risk: adds dependencies", "high risk: uses an external service"] },
    ]);
    const p1 = t.store.state!.phases[0]!;
    expect(p1).toMatchObject({ status: "waiting-human", advice: { decisions: DECISIONS, costUsd: 0.12, model: "m-advice", at: NOW.toISOString() } });
    expect(p1.adviceError).toBeUndefined();
    expect(result.state.phases[0]!.advice?.decisions).toEqual(DECISIONS);
    expect(t.events.find((e) => e.step === "phase:advice")).toMatchObject({ taskId: "phase-p-tr-p1", outcome: "ok", costUsd: 0.12, model: "m-advice" });
  });

  it("never asks for advice when the phase merges", async () => {
    const advisor = new FakeAdvisor(async () => ({ decisions: DECISIONS }));
    const t = setup([opened("low"), opened("low")], advisor);
    expect((await runPhases({ record }, t.deps)).status).toBe("done");
    expect(advisor.calls).toEqual([]);
  });

  it("falls back to the plain causes when the advice call fails, recording the error and what it cost", async () => {
    const t = setup([opened("high")], new FakeAdvisor(new AgentFailure("agent ended with error_max_budget_usd", 0.5)));
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("waiting-human");
    const p1 = t.store.state!.phases[0]!;
    expect(p1.status).toBe("waiting-human");
    expect(p1.reasons).toEqual(["high risk: adds dependencies", "high risk: uses an external service"]);
    expect(p1.advice).toBeUndefined();
    expect(p1.adviceError).toBe("agent ended with error_max_budget_usd");
    expect(t.events.find((e) => e.step === "phase:advice")).toMatchObject({ outcome: "error", costUsd: 0.5, detail: { error: "agent ended with error_max_budget_usd" } });
  });

  it("treats advice that breaks the rules (one option, recommendation out of range) as a failed call", async () => {
    const bad: AdviceDecision[] = [{ question: "¿?", options: [DECISIONS[0]!.options[0]!], recommended: 3 }];
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: bad })));
    await runPhases({ record }, t.deps);
    const p1 = t.store.state!.phases[0]!;
    expect(p1.advice).toBeUndefined();
    expect(p1.adviceError).toMatch(/2 to 4 options/);
  });

  it("asks again on demand with the owner's draft, replacing the stored advice", async () => {
    const first = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, first.deps);
    const again: AdviceDecision[] = [{ ...DECISIONS[0]!, recommended: 1 }];
    const advisor = new FakeAdvisor(async () => ({ decisions: again }));
    const result = await advisePhase("/repo/tr", "p1", { store: first.store, audit: first.deps.audit, advisor, plans, now: () => NOW }, "nada de servicios externos");
    expect(advisor.calls[0]).toMatchObject({ idea: "un traductor en pantalla", reasons: ["high risk: adds dependencies", "high risk: uses an external service"], draft: "nada de servicios externos" });
    expect(result.phases[0]!.advice?.decisions).toEqual(again);
    expect(first.store.state!.phases[0]!.advice?.decisions).toEqual(again);
  });

  it("refuses to advise a phase that is not waiting for the owner", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, t.deps);
    await expect(advisePhase("/repo/tr", "p2", { store: t.store, audit: t.deps.audit, advisor: new FakeAdvisor(async () => ({ decisions: DECISIONS })), plans }))
      .rejects.toThrow(/p2.*pending, not waiting-human/);
  });

  it("keeps a decision the owner took while the advice was being prepared, and drops that late advice", async () => {
    let t!: ReturnType<typeof setup>;
    const advisor = new FakeAdvisor(async () => {
      await resolvePhase("/repo/tr", "p1", "skip", t.deps);
      return { decisions: DECISIONS };
    });
    t = setup([opened("high")], advisor);
    const result = await runPhases({ record }, t.deps);
    expect(t.store.state!.phases[0]).toMatchObject({ status: "skipped" });
    expect(t.store.state!.phases[0]!.advice).toBeUndefined();
    expect(result.state.phases[0]!.status).toBe("skipped");
    expect(t.events.find((e) => e.step === "phase:advice")).toMatchObject({ outcome: "info", costUsd: 0.12, detail: { dropped: "the phase changed while the advice was prepared" } });
  });

  it("marks a run whose phase the owner decided during the advice as superseded, so its caller reports nothing over the new run", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup([opened("high")], new FakeAdvisor(async () => {
      await resolvePhase("/repo/tr", "p1", "retry", t.deps, "usa Opus-MT");
      return { decisions: DECISIONS };
    }));
    const result = await runPhases({ record }, t.deps);
    expect(result.superseded).toBe("p1");
    expect(t.store.state!.phases[0]).toMatchObject({ status: "pending", answer: { text: "usa Opus-MT" } });
  });

  it("still reports a run as waiting when its own advice lost only to a re-ask, the phase still waiting", async () => {
    let t!: ReturnType<typeof setup>;
    let tick = 0;
    const clock = () => new Date(NOW.getTime() + 1000 * ++tick);
    const newer: AdviceDecision[] = [{ ...DECISIONS[0]!, question: "newer" }];
    t = setup([opened("high")], new FakeAdvisor(async () => {
      await advisePhase("/repo/tr", "p1", { store: t.store, audit: t.deps.audit, advisor: new FakeAdvisor(async () => ({ decisions: newer })), plans, now: clock }, "otra cosa");
      return { decisions: DECISIONS };
    }));
    const result = await runPhases({ record }, { ...t.deps, now: clock });
    expect(result.superseded).toBeUndefined();
    expect(result.status).toBe("waiting-human");
    expect(result.state.phases[0]!.advice?.decisions).toEqual(newer);
  });

  it("refuses a re-ask whose advice was dropped because the phase changed meanwhile, keeping the newer advice", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, t.deps);
    const newer: AdviceDecision[] = [{ ...DECISIONS[0]!, question: "newer" }];
    let tick = 0;
    const clock = () => new Date(NOW.getTime() + 1000 * ++tick);
    const slow = new FakeAdvisor(async () => {
      // Another process saves its own advice for the same phase first.
      await advisePhase("/repo/tr", "p1", { store: t.store, audit: t.deps.audit, advisor: new FakeAdvisor(async () => ({ decisions: newer })), plans, now: clock });
      return { decisions: DECISIONS };
    });
    await expect(advisePhase("/repo/tr", "p1", { store: t.store, audit: t.deps.audit, advisor: slow, plans, now: clock }, "quiero la opción b")).rejects.toThrow(/changed while the advice was prepared/);
    expect(t.store.state!.phases[0]!.advice?.decisions).toEqual(newer);
  });

  it("never fails the run when saving or auditing the advice fails: the phase still waits with its causes", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    const save = t.store.save.bind(t.store);
    t.store.save = async (repo, s) => {
      if (s.phases[0]?.advice) throw new Error("disk full");
      await save(repo, s);
    };
    const result = await runPhases({ record }, t.deps);
    expect(result.status).toBe("waiting-human");
    expect(t.store.state!.phases[0]).toMatchObject({ status: "waiting-human", reasons: ["high risk: adds dependencies", "high risk: uses an external service"] });
    const audited = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    audited.deps.audit = { record: async (e: AuditEvent) => { if (e.step === "phase:advice") throw new Error("audit down"); } };
    expect((await runPhases({ record }, audited.deps)).status).toBe("waiting-human");
  });

  it("drops the advice once the owner decides", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, t.deps);
    const { state } = await resolvePhase("/repo/tr", "p1", "retry", t.deps, "usa Opus-MT");
    expect(state.phases[0]!.advice).toBeUndefined();
    expect(state.phases[0]!.adviceError).toBeUndefined();
  });
});

describe("advice hardening", () => {
  it("keeps the advice the owner had when asking again fails, recording only the error", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, t.deps);
    const failing = new FakeAdvisor(new AgentFailure("agent ended with error_max_budget_usd", 0.5));
    let tick = 0;
    const state = await advisePhase("/repo/tr", "p1", { store: t.store, audit: t.deps.audit, advisor: failing, plans, now: () => new Date(NOW.getTime() + 1000 * ++tick) });
    expect(state.phases[0]!.advice?.decisions).toEqual(DECISIONS);
    expect(state.phases[0]!.adviceError).toBe("agent ended with error_max_budget_usd");
    expect(t.store.state!.phases[0]!.advice?.decisions).toEqual(DECISIONS);
  });

  it("does not fail a re-ask whose advice was saved when the audit log fails afterwards", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    await runPhases({ record }, t.deps);
    const audit = { record: async (e: AuditEvent) => { if (e.step === "phase:advice") throw new Error("audit down"); } };
    const state = await advisePhase("/repo/tr", "p1", { store: t.store, audit, advisor: new FakeAdvisor(async () => ({ decisions: DECISIONS })), plans, now: () => new Date(NOW.getTime() + 5000) });
    expect(state.phases[0]!.advice?.decisions).toEqual(DECISIONS);
  });

  it("writes the advice and the owner's decision through the store's locked update when it has one", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    const updates: string[] = [];
    const locked = Object.assign(t.store, {
      update: async (_repo: string, fn: (s: PhaseRunState | undefined) => PhaseRunState | undefined) => {
        updates.push("update");
        const next = fn(t.store.state);
        if (next) t.store.state = structuredClone(next);
        return t.store.state;
      },
    });
    await runPhases({ record }, { ...t.deps, store: locked });
    // The run's own writes (create, claim, finish) and the advice are all locked updates.
    expect(updates).toHaveLength(4);
    await resolvePhase("/repo/tr", "p1", "skip", { ...t.deps, store: locked });
    expect(updates).toHaveLength(5);
    expect(t.store.state!.phases[0]!.status).toBe("skipped");
  });
});

describe("advice when the lock is busy", () => {
  /** A locked store whose update refuses with a lock timeout whenever it would save advice, `refusals` times. */
  const busyStore = (t: ReturnType<typeof setup>, refusals: number) => {
    let refused = 0;
    return Object.assign(t.store, {
      update: async (_repo: string, fn: (s: PhaseRunState | undefined) => PhaseRunState | undefined) => {
        const next = fn(t.store.state);
        if (next?.phases.some((p) => p.advice) && refused < refusals) {
          refused++;
          throw new LockTimeoutError("The phases file is locked by another process; try again.");
        }
        if (next) t.store.state = structuredClone(next);
        return next ?? t.store.state;
      },
    });
  };

  it("retries the save of a paid advice and keeps it when the lock frees up", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    const store = busyStore(t, 2);
    const result = await runPhases({ record }, { ...t.deps, store });
    expect(result.state.phases[0]!.advice?.decisions).toEqual(DECISIONS);
    expect(t.store.state!.phases[0]!.advice?.decisions).toEqual(DECISIONS);
    expect(t.events.filter((e) => e.step === "phase:advice")).toEqual([expect.objectContaining({ outcome: "ok", costUsd: 0.12 })]);
  });

  it("still audits the cost of an advice whose save the lock kept refusing, and tells the owner who asked again", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    const store = busyStore(t, 0);
    await runPhases({ record }, { ...t.deps, store });
    const again = busyStore(t, 100);
    const advisor = new FakeAdvisor(async () => ({ decisions: DECISIONS }));
    await expect(advisePhase("/repo/tr", "p1", { store: again, audit: t.deps.audit, advisor, plans, now: () => new Date(NOW.getTime() + 1000) })).rejects.toThrow(/locked by another process/);
    const lost = t.events.filter((e) => e.step === "phase:advice").at(-1)!;
    expect(lost).toMatchObject({ taskId: "phase-p-tr-p1", outcome: "error", costUsd: 0.12, detail: { error: expect.stringMatching(/locked by another process/) } });
    expect(t.store.state!.phases[0]!.advice?.decisions).toEqual(DECISIONS);
  });

  it("does not fail the run when the lock refused the advice for good: the phase waits and the cost is audited", async () => {
    const t = setup([opened("high")], new FakeAdvisor(async () => ({ decisions: DECISIONS })));
    const store = busyStore(t, 100);
    const result = await runPhases({ record }, { ...t.deps, store });
    expect(result.status).toBe("waiting-human");
    expect(t.store.state!.phases[0]).toMatchObject({ status: "waiting-human" });
    expect(t.store.state!.phases[0]!.advice).toBeUndefined();
    expect(t.events.find((e) => e.step === "phase:advice")).toMatchObject({ outcome: "error", costUsd: 0.12 });
  });
});

describe("adviceProblem", () => {
  it("accepts one or more decisions with 2 to 4 options and a recommendation among them", () => {
    expect(adviceProblem(DECISIONS)).toBeUndefined();
  });
  it("names what is wrong", () => {
    const five = Array.from({ length: 5 }, () => DECISIONS[0]!.options[0]!);
    expect(adviceProblem([])).toMatch(/no decision/);
    expect(adviceProblem([{ ...DECISIONS[0]!, options: five }])).toMatch(/2 to 4 options/);
    expect(adviceProblem([{ ...DECISIONS[0]!, recommended: 2 }])).toMatch(/recommend/);
  });
});
