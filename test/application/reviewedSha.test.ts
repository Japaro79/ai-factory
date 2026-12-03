import { describe, expect, it } from "vitest";
import { runTask, type FactorySettings } from "../../src/application/runTask.ts";
import { GhMerger } from "../../src/adapters/ghMerger.ts";
import { FakePublisher, FakeSource, FakeSpecWriter, FakeWorkspaces, MemoryAudit, RecordingBuilder, ScriptedChecks, passing } from "./fakes.ts";

const settings: FactorySettings = { maxRounds: 3, maxCostUsd: 15, specPath: (t) => `odd/tasks/factory-${t.id}.md`, riskRules: { highRiskPaths: [], maxLowRiskChangedLines: 300, testPathPatterns: ["test/**"] } };

class ShaWorkspaces extends FakeWorkspaces {
  log: string[] = [];
  n = 0;
  async commitAll(ws: never, m: string) { this.n++; this.log.push(`commit:${this.n}`); return super.commitAll(ws, m); }
  async diff() { this.log.push(`diff@${this.n}`); return super.diff(); }
  async push() { this.log.push(`push@${this.n}`); return super.push(); }
  async headCommit() { this.log.push(`head@${this.n}`); return `${String(this.n).padStart(7, "a")}`; }
}

describe("probe: reviewed sha", () => {
  it("S2: headCommit is read at the last reviewed commit, right before push, with no commit in between", async () => {
    const ws = new ShaWorkspaces();
    const out = await runTask(7, { source: new FakeSource(), workspaces: ws, checks: new ScriptedChecks([{ passed: true, output: "ok" }]), specWriter: new FakeSpecWriter(), builder: new RecordingBuilder(), reviewers: [passing("security"), passing("ux"), passing("ui"), passing("code")], publisher: new FakePublisher(), audit: new MemoryAudit() } as never, settings);
    expect(out.status).toBe("pr-opened");
    const i = ws.log.indexOf(`head@${ws.n}`);
    expect(ws.log[i + 1]).toBe(`push@${ws.n}`);
    expect(ws.log.slice(0, i).filter((x) => x.startsWith("commit")).length).toBe(ws.n);
    expect((out as { headSha: string }).headSha).toBe(String(ws.n).padStart(7, "a"));
  });
});

describe("probe: GhMerger sha guard boundaries", () => {
  const mk = () => { const calls: string[][] = []; return { calls, m: new GhMerger(async (_c: string, a: string[]) => { calls.push(a); return { code: 0, stdout: "", stderr: "" } as never; }) }; };
  for (const bad of ["", "abc123", "g".repeat(7), "a".repeat(65), " abc1234", "abc1234\n", "abc1234 --admin", "--admin"]) {
    it(`refuses ${JSON.stringify(bad)} before any gh call`, async () => {
      const { calls, m } = mk();
      await expect(m.merge("u", bad)).rejects.toThrow(/is not a commit sha, refusing to merge u/);
      expect(calls).toEqual([]);
    });
  }
  for (const ok of ["abc1234", "ABCDEF1", "a".repeat(40), "a".repeat(64)]) {
    it(`accepts ${ok.length}-char sha`, async () => {
      const { calls, m } = mk();
      await m.merge("u", ok);
      expect(calls).toEqual([["pr", "merge", "u", "--merge", "--match-head-commit", ok]]);
    });
  }
  it("undefined sha (outcome missing headSha) is refused", async () => {
    const { calls, m } = mk();
    await expect(m.merge("u", undefined as never)).rejects.toThrow(/refusing to merge u/);
    expect(calls).toEqual([]);
  });
});
