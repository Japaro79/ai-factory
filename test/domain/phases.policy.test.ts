import { describe, expect, it } from "vitest";
import { runTask, type FactorySettings } from "../../src/application/runTask.ts";
import { mergeDecision } from "../../src/domain/phases.ts";
import { REVIEW_LENSES, type ReviewLens, type Severity, type TaskOutcome } from "../../src/domain/types.ts";
import { FakePublisher, FakeSource, FakeSpecWriter, FakeWorkspaces, MemoryAudit, RecordingBuilder, ScriptedChecks, ScriptedReviewer, passing } from "../application/fakes.ts";

type Opened = Extract<TaskOutcome, { status: "pr-opened" }>;
const base = (): Opened => ({ status: "pr-opened", prUrl: "https://github.com/a/b/pull/1", headSha: "abc1234", approved: true, risk: { level: "low", reasons: [] }, rounds: 1, costUsd: 1, checksPassed: true, verdicts: REVIEW_LENSES.map((lens) => ({ lens, summary: "ok", findings: [] })), missingLenses: [] });

describe("S19 mergeDecision truth table", () => {
  const sev: Array<Severity | null> = [null, "minor", "major", "blocker"];
  const lensSets: Array<{ name: string; verdicts: ReviewLens[]; missing: ReviewLens[] }> = [
    { name: "all4", verdicts: [...REVIEW_LENSES], missing: [] },
    { name: "3+dup", verdicts: ["security", "security", "ux", "code"], missing: [] },
    { name: "4 but missing listed", verdicts: [...REVIEW_LENSES], missing: ["ui"] },
    { name: "none", verdicts: [], missing: [] },
  ];
  for (const risk of ["low", "high"] as const)
    for (const checks of [true, false])
      for (const approved of [true, false])
        for (const ls of lensSets)
          for (const s of sev)
            it(risk + "/" + checks + "/" + approved + "/" + ls.name + "/" + s, () => {
              const o: Opened = { ...base(), risk: { level: risk, reasons: [] }, checksPassed: checks, approved, missingLenses: ls.missing,
                verdicts: ls.verdicts.map((lens, i) => ({ lens, summary: "", findings: s && i === 0 ? [{ severity: s, file: "", message: "m" }] : [] })) };
              const expected = risk === "low" && checks && approved && ls.name === "all4" && (s === null || s === "minor");
              expect(mergeDecision(o).merge).toBe(expected);
            });
  it("failed never merges", () => expect(mergeDecision({ status: "failed", reason: "x", costUsd: 0 }).merge).toBe(false));
});

const settings: FactorySettings = { maxRounds: 2, maxCostUsd: 15, specPath: (t) => "odd/" + t.id + ".md", riskRules: { highRiskPaths: [], maxLowRiskChangedLines: 300, testPathPatterns: ["test/**"] } };
describe("runTask final-round consistency", () => {
  it("round 1 checks pass + major, round 2 checks fail + clean: outcome reflects round 2", async () => {
    const sec = new ScriptedReviewer("security", [{ lens: "security", summary: "", findings: [{ severity: "major", file: "a", message: "m" }] }, { lens: "security", summary: "", findings: [] }]);
    const d = { source: new FakeSource(), workspaces: new FakeWorkspaces(), checks: new ScriptedChecks([{ passed: true, output: "" }, { passed: false, output: "red" }]), specWriter: new FakeSpecWriter(), builder: new RecordingBuilder(), reviewers: [sec, passing("ux"), passing("ui"), passing("code")], publisher: new FakePublisher(), audit: new MemoryAudit() };
    const o = await runTask(7, d as never, settings);
    expect(o).toMatchObject({ status: "pr-opened", approved: false, checksPassed: false, rounds: 2 });
    expect(o.status === "pr-opened" && o.verdicts.flatMap((v) => v.findings)).toEqual([]);
    expect(mergeDecision(o).merge).toBe(false);
  });
});
