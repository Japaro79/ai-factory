import { describe, expect, it } from "vitest";
import { addVersion, approve, isPlatform, planId, renderPlanMarkdown, validatePlan, type PlanRecord } from "../../src/domain/plan.ts";
import { DEFAULT_README_PATH, DEFAULT_SMOKE_TIMEOUT_SECONDS } from "../../src/domain/delivery.ts";
import { plan } from "./planFixture.ts";

const now = new Date("2026-12-02T10:20:30.456Z");
const delivery = {
  platforms: ["windows", "linux"] as ("windows" | "linux")[],
  smoke: { command: "npm start", timeoutSeconds: 30, expectOutput: "ready on \\d+" },
  readme: { path: "README.md" },
  builds: {
    windows: { command: "npm run dist", artifacts: ["dist/app.exe", "dist/app.msi"] },
    linux: { command: "npm run dist:linux", artifacts: ["dist/app.AppImage"] },
  },
};
const draft = (): PlanRecord => ({ id: "x", idea: "shop", platform: "pc", status: "draft", versions: [{ version: 1, plan: plan(), request: "shop", createdAt: now.toISOString() }] });

describe("plan domain rules", () => {
  it("builds a file-safe id from the timestamp and a slug of the idea", () => {
    expect(planId("A Todo list: for the Acme team!", now)).toBe("20261202-102030-a-todo-list-for-the-acme-team");
    expect(planId("???", now)).toBe("20261202-102030-plan");
    expect(planId("x".repeat(80), now).length).toBeLessThanOrEqual(16 + 30);
  });

  it("accepts only pc, mobile or both as platform", () => {
    expect(["pc", "mobile", "both"].every(isPlatform)).toBe(true);
    expect(isPlatform("web")).toBe(false);
  });

  it("rejects a plan with no phases, duplicate phase ids or another platform", () => {
    expect(() => validatePlan(plan())).not.toThrow();
    expect(() => validatePlan(plan({ phases: [] }))).toThrow("Invalid plan: it has no phases.");
    const phase = { id: "p1", title: "t", goal: "g", tasks: [] };
    expect(() => validatePlan(plan({ phases: [phase, phase] }))).toThrow('Invalid plan: duplicate phase id "p1".');
    expect(() => validatePlan(plan(), "mobile")).toThrow('it targets "pc" but the requested platform is "mobile"');
  });

  it("adds versions in order and refuses once approved", () => {
    const next = addVersion(draft(), plan({ summary: "v2" }), "more", now);
    expect(next.versions.map((v) => [v.version, v.request])).toEqual([[1, "shop"], [2, "more"]]);
    expect(draft().versions).toHaveLength(1);
    expect(() => addVersion(approve(next), plan(), "late", now)).toThrow("already approved; it cannot be revised");
  });

  it("approves the latest version by default, or a given one, and refuses unknown or repeated approvals", () => {
    const two = addVersion(draft(), plan(), "more", now);
    expect(approve(two)).toMatchObject({ status: "approved", approvedVersion: 2 });
    expect(approve(two, 1).approvedVersion).toBe(1);
    expect(() => approve(two, 3)).toThrow("has no version 3");
    expect(() => approve(approve(two))).toThrow("already approved (v2)");
  });

  it("renders the human-readable version file", () => {
    const md = renderPlanMarkdown(draft(), 1);
    for (const part of ["# Plan x - v1", "Platform: pc", "TypeScript + Electron: One codebase", "- Catalog: Browse items", "- Item: id, title", "### p1. Skeleton", "- scaffold", "- scope"]) expect(md).toContain(part);
    expect(() => renderPlanMarkdown(draft(), 2)).toThrow("has no version 2");
  });

  it("renders a plan without delivery exactly as before, with no Delivery section", () => {
    const expected = [
      "# Plan x - v1",
      "",
      "Platform: pc",
      "Created: 2026-12-02T10:20:30.456Z",
      "Request: shop",
      "",
      "## Summary",
      "",
      "A shop app",
      "",
      "## Stack",
      "",
      "TypeScript + Electron: One codebase for desktop.",
      "",
      "## Features",
      "",
      "- Catalog: Browse items",
      "",
      "## Data",
      "",
      "- Item: id, title",
      "",
      "## Phases",
      "",
      "### p1. Skeleton",
      "",
      "Runs",
      "",
      "- scaffold",
      "",
      "## Risks",
      "",
      "- scope",
      "",
    ].join("\n");
    expect(renderPlanMarkdown(draft(), 1)).toBe(expected);
  });

  it("renders the delivery proposal with every command in code formatting", () => {
    const record = draft();
    record.versions[0]!.plan = plan({ delivery });
    const md = renderPlanMarkdown(record, 1);
    const section = md.slice(md.indexOf("## Delivery"));
    expect(section).toBe(
      [
        "## Delivery",
        "",
        "Platforms: windows, linux",
        "Smoke: `npm start` (timeout 30s, expected output: `ready on \\d+`)",
        "Builds:",
        "- windows: `npm run dist` produces `dist/app.exe`, `dist/app.msi`",
        "- linux: `npm run dist:linux` produces `dist/app.AppImage`",
        "",
      ].join("\n"),
    );
    expect(md.indexOf("## Risks")).toBeLessThan(md.indexOf("## Delivery"));
  });

  const withSmokeText = (over: object) => plan({ delivery: { ...delivery, smoke: { ...delivery.smoke, ...over } } });
  const withBuildText = (command: string, artifacts: string[]) => plan({ delivery: { ...delivery, builds: { ...delivery.builds, windows: { command, artifacts } } } });

  it.each(["echo safe\nrm -rf ~", "a\r\nb", "a\tb", "a\0b", "\u200b", "npm\u202Estart", "\ufeffnpm start", "a\u0085b"])(
    "refuses a command with a control or invisible character: %j",
    (value) => {
      expect(() => validatePlan(withSmokeText({ command: value }))).toThrow(/Invalid plan: .*control or invisible character/);
      expect(() => validatePlan(withBuildText(value, ["dist/a.exe"]))).toThrow(/Invalid plan: .*control or invisible character/);
    },
  );

  it.each(["C:\\x", "\\\\server\\share", "..\\b", "a\\..\\..\\b", "a/..", "a\nb", " ", "~/x", "a\u200bb"])("refuses the artifact %j", (value) => {
    expect(() => validatePlan(withBuildText("npm run dist", [value]))).toThrow(/Invalid plan: .*artifact/);
  });

  it("refuses an expected output with a newline, a readme path outside the repository and a build for an unlisted platform", () => {
    expect(() => validatePlan(withSmokeText({ expectOutput: "a\nb" }))).toThrow(/Invalid plan: .*control or invisible character/);
    for (const path of ["/README.md", "C:\\README.md", "../README.md", "a\\..\\README.md", "R\nEADME.md", " ", "~/README.md"]) {
      expect(() => validatePlan(plan({ delivery: { ...delivery, readme: { path } } })), path).toThrow(/Invalid plan: .*readme/);
    }
    expect(() => validatePlan(plan({ delivery: { ...delivery, readme: { path: "docs/README.md" } } }))).not.toThrow();
    expect(() => validatePlan(plan({ delivery: { ...delivery, platforms: ["windows"] } }))).toThrow('Invalid plan: the delivery has a build for "linux" but it is not in its platforms.');
  });

  it("shows a readme path that is not the default", () => {
    const record = draft();
    record.versions[0]!.plan = plan({ delivery: { ...delivery, readme: { path: "docs/RUN.md" } } });
    expect(renderPlanMarkdown(record, 1)).toContain("Readme: `docs/RUN.md`\n");
    record.versions[0]!.plan = plan({ delivery });
    expect(renderPlanMarkdown(record, 1)).not.toContain("Readme:");
  });

  it.each(["\u00a0", "\u2028", "\u2029", "\u3164", "\u2800"])("refuses the space-like character %j in every delivery text field", (ch) => {
    const hidden = /Invalid plan: .*control or invisible character/;
    expect(() => validatePlan(withSmokeText({ command: `npm${ch}start` }))).toThrow(hidden);
    expect(() => validatePlan(withSmokeText({ expectOutput: `ready${ch}on` }))).toThrow(hidden);
    expect(() => validatePlan(plan({ delivery: { ...delivery, readme: { path: `docs${ch}RUN.md` } } }))).toThrow(hidden);
    expect(() => validatePlan(withBuildText(`npm${ch}run dist`, ["dist/a.exe"]))).toThrow(hidden);
    expect(() => validatePlan(withBuildText("npm run dist", [`dist/a${ch}.exe`]))).toThrow(/Invalid plan: .*artifact/);
  });

  it("still accepts a plain space in commands, patterns and paths", () => {
    expect(() => validatePlan(plan({ delivery }))).not.toThrow();
    expect(() => validatePlan(withBuildText("npm run dist", ["dist/my app.exe"]))).not.toThrow();
  });

  it.each(["\u1680", "\u2000", "\u202f", "\u205f", "\u3000", "\u115f", "\u1160", "\uffa0", "\u034f", "\ufe0f", "\u{E0100}"])(
    "refuses any other space or invisible character: %j",
    (ch) => {
      expect(() => validatePlan(withSmokeText({ command: `npm${ch}start` }))).toThrow(/Invalid plan: .*control or invisible character/);
    },
  );

  it.each([`echo "a 'b'" | grep x && dir > out.txt`, "C:\\Tools\\app.exe --flag", "npm run año", "启动 应用"])("accepts the ordinary command %j", (command) => {
    expect(() => validatePlan(withSmokeText({ command }))).not.toThrow();
  });

  it.each(["*", "(?i)x", "a{2,1}"])("refuses the expected output %j, which deliver could not compile", (expectOutput) => {
    expect(() => validatePlan(withSmokeText({ expectOutput }))).toThrow(/Invalid plan: the delivery smoke expected output is not a valid regular expression/);
  });

  it.each(["\\-", "a{", "\\k<n>"])("accepts the expected output %j, which deliver compiles without flags", (expectOutput) => {
    expect(() => validatePlan(withSmokeText({ expectOutput }))).not.toThrow();
  });

  it.each(["ready (", "[a-"])("refuses an expected output that is not a valid regular expression: %j", (expectOutput) => {
    expect(() => validatePlan(withSmokeText({ expectOutput }))).toThrow(/Invalid plan: the delivery smoke expected output is not a valid regular expression/);
    expect(() => validatePlan(withSmokeText({ expectOutput: "ready on \\d+" }))).not.toThrow();
  });

  it("renders the schema defaults when the smoke timeout is absent and hides the default readme path", () => {
    const record = draft();
    record.versions[0]!.plan = plan({ delivery: { ...delivery, smoke: { command: "npm start" } as unknown as typeof delivery.smoke, readme: { path: DEFAULT_README_PATH } } });
    const md = renderPlanMarkdown(record, 1);
    expect(md).toContain(`Smoke: \`npm start\` (timeout ${DEFAULT_SMOKE_TIMEOUT_SECONDS}s)`);
    expect(md).not.toContain("Readme:");
  });

  it("refuses a delivery with an empty command or an artifact outside the repository", () => {
    expect(() => validatePlan(plan({ delivery }))).not.toThrow();
    const withSmoke = (command: string) => plan({ delivery: { ...delivery, smoke: { command, timeoutSeconds: 30 } } });
    const withBuild = (command: string, artifacts: string[]) => plan({ delivery: { ...delivery, builds: { windows: { command, artifacts } } } });
    expect(() => validatePlan(withSmoke("  "))).toThrow("Invalid plan: the delivery smoke command is empty.");
    expect(() => validatePlan(withBuild("", ["dist/a.exe"]))).toThrow('Invalid plan: the delivery build command for "windows" is empty.');
    for (const bad of ["/etc/app", "C:\\app.exe", "\\\\share\\app.exe", "../out/app.exe", "dist/../../app.exe"]) {
      expect(() => validatePlan(withBuild("npm run dist", [bad])), bad).toThrow(`Invalid plan: the delivery artifact "${bad}" for "windows" must be a path inside the repository.`);
    }
  });
});
