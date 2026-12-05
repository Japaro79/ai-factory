import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addVersion, approve, type Plan, type PlanRecord } from "../../src/domain/plan.ts";
import { scaffoldFor, validateProjectName } from "../../src/domain/scaffold.ts";

const plan = (stack: string): Plan => ({
  summary: "A shop for acme.",
  platform: "pc",
  stack: { name: stack, reason: "Because." },
  features: [{ name: "Cart", description: "Holds items" }],
  data: [{ name: "Item", fields: ["id"] }],
  phases: [
    { id: "p1", title: "Skeleton", goal: "Runs.", tasks: ["Scaffold", "Cart"] },
    { id: "P 2", title: "Polish", goal: "Nice.", tasks: [] },
  ],
  risks: [],
});

function approved(stack: string): PlanRecord {
  const now = new Date("2026-12-01T10:00:00Z");
  let record: PlanRecord = { id: "20261201-100000-shop", idea: "a shop", platform: "pc", status: "draft", versions: [] };
  record = addVersion(record, plan(stack), "a shop", now);
  record = addVersion(record, plan(stack), "more", now);
  return approve(record, 2);
}

const paths = (stack: string) => scaffoldFor(approved(stack), "acme-shop").files.map((f) => f.path);

describe("scaffoldFor", () => {
  it("builds each known stack template", () => {
    expect(paths("TypeScript + Electron")).toEqual(expect.arrayContaining(["package.json", "tsconfig.json", "src/main.cjs", "src/index.ts", "test/index.test.ts"]));
    expect(scaffoldFor(approved("TypeScript + Expo (React Native)"), "acme-shop").template).toBe("expo");
    expect(paths("TypeScript + Expo (React Native)")).toEqual(expect.arrayContaining(["package.json", "app.json", "App.tsx", "test/index.test.ts"]));
    expect(paths("TypeScript on Node.js")).toEqual(expect.arrayContaining(["package.json", "tsconfig.json", "src/index.ts", "test/index.test.ts"]));
    const node = scaffoldFor(approved("TypeScript on Node.js"), "acme-shop");
    const pkg = JSON.parse(node.files.find((f) => f.path === "package.json")!.content) as { name: string; scripts: Record<string, string> };
    expect([pkg.name, pkg.scripts.test]).toEqual(["acme-shop", "vitest run"]);
    expect(node.configurable).toBe(true);
  });

  it("makes the Electron main process print '<name> ready' once its first window has loaded", async () => {
    const main = scaffoldFor(approved("TypeScript + Electron"), "acme-shop").files.find((f) => f.path === "src/main.cjs")!.content;
    const lines: string[] = [];
    let finishLoad!: () => void;
    const loaded = new Promise<void>((resolve) => (finishLoad = resolve));
    const electron = {
      app: { whenReady: () => Promise.resolve(), on: () => undefined, quit: () => undefined },
      BrowserWindow: class {
        loadFile() {
          return loaded;
        }
      },
    };
    const fakeRequire = (id: string) => (id === "electron" ? electron : require(id));
    new Function("require", "__dirname", "console", main)(fakeRequire, "/app/src", { log: (line: string) => lines.push(line) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lines).toEqual([]); // nothing before the page has loaded
    finishLoad();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lines).toEqual(["acme-shop ready"]);
  });

  it("leaves the node and expo entry files without the ready line", () => {
    for (const stack of ["TypeScript on Node.js", "TypeScript + Expo (React Native)"]) {
      for (const f of scaffoldFor(approved(stack), "acme-shop").files) {
        if (f.path.startsWith("src/") || f.path === "App.tsx") expect(f.content).not.toContain("ready");
      }
    }
  });

  it("falls back to README and .gitignore only for an unknown stack, inventing no commands", () => {
    const s = scaffoldFor(approved("Go + Fyne"), "acme-shop");
    expect(s.template).toBe("generic");
    expect(s.configurable).toBe(false);
    expect(s.files.map((f) => f.path).filter((p) => !p.startsWith("docs/") && !p.startsWith(".factory/"))).toEqual(["README.md", ".gitignore"]);
    expect(s.files.find((f) => f.path === "README.md")!.content).not.toMatch(/npm|go run/);
  });

  it("always adds a README with a Run section and a code block, every plan version, a spec per phase and app.json", () => {
    const s = scaffoldFor(approved("TypeScript + Electron"), "acme-shop");
    const byPath = new Map(s.files.map((f) => [f.path, f.content]));
    const readme = byPath.get("README.md")!;
    expect(readme).toContain("# acme-shop");
    expect(readme).toMatch(/## Run\n\n```\nnpm install\nnpm start\n```/);
    expect(readme).toMatch(/## Test\n\n```\nnpm test\n```/);
    expect([...byPath.keys()].filter((p) => p.startsWith("docs/plan/"))).toEqual(["docs/plan/v1.md", "docs/plan/v2.md"]);
    expect(byPath.get("docs/plan/v2.md")).toContain("Request: more");
    expect(byPath.get("docs/specs/phase-p1.md")).toContain("- Scaffold");
    expect(byPath.has("docs/specs/phase-p-2.md")).toBe(true);
    expect(byPath.has(".gitignore")).toBe(true);
    expect(JSON.parse(byPath.get(".factory/app.json")!)).toEqual({ planId: "20261201-100000-shop", planVersion: 2, platform: "pc", stack: "TypeScript + Electron" });
    expect(byPath.has(".factory/project.json")).toBe(false);
  });

  it("ignores the phase state, its lock files and temp files in every stack, but keeps .factory/project.json tracked", () => {
    const dir = mkdtempSync(join(tmpdir(), "scaffold-ignore-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      for (const stack of ["TypeScript on Node.js", "TypeScript + Electron", "TypeScript + Expo (React Native)", "Go + Fyne"]) {
        const content = scaffoldFor(approved(stack), "acme-shop").files.find((f) => f.path === ".gitignore")!.content;
        writeFileSync(join(dir, ".gitignore"), content);
        const ignored = (p: string) => spawnSync("git", ["check-ignore", "-q", p], { cwd: dir }).status === 0;
        for (const p of [".factory/phases.json", ".factory/phases.json.lock", ".factory/phases.json.lock.takeover", ".factory/phases.json.123.0b1e7f2a-0000-4000-8000-000000000000.tmp", ".factory/runs/x.jsonl"]) {
          expect([stack, p, ignored(p)]).toEqual([stack, p, true]);
        }
        expect([stack, ignored(".factory/project.json")]).toEqual([stack, false]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a plan that is not approved and an invalid name", () => {
    const draft: PlanRecord = { ...approved("TypeScript + Electron"), status: "draft", approvedVersion: undefined };
    expect(() => scaffoldFor(draft, "acme-shop")).toThrow("is not approved yet. Approve it first: factory plan approve 20261201-100000-shop");
    for (const bad of ["Acme", "acme_shop", "-acme", "acme--shop", "a b", "../x", ""]) {
      expect(() => validateProjectName(bad)).toThrow(`Invalid project name "${bad}"`);
    }
    expect(() => validateProjectName("acme-shop-2")).not.toThrow();
  });
});
