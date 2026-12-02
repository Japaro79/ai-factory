import { describe, expect, it } from "vitest";
import { buildPlan, defaultBuilds, deliveryDecision, mergeBuilds, readmeIsRunnable } from "../../src/domain/delivery.ts";

const fenced = (heading: string, level = 2) => `# Shop\n\n${"#".repeat(level)} ${heading}\n\n\`\`\`sh\nnpm start\n\`\`\`\n`;

describe("readmeIsRunnable", () => {
  it.each(["Run it", "Start", "Getting started", "Usage", "Install"])("accepts a %s heading with a code block", (heading) => {
    expect(readmeIsRunnable(fenced(heading))).toMatchObject({ ok: true });
  });

  it("rejects a README without any code block", () => {
    const r = readmeIsRunnable("# Shop\n\n## Usage\n\nJust use it.\n");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("fenced code block");
  });

  it("rejects a code block under a heading that is not about running", () => {
    expect(readmeIsRunnable(fenced("License")).ok).toBe(false);
  });

  it("rejects a code block that comes after the next heading of the same level", () => {
    expect(readmeIsRunnable("## Usage\n\ntext\n\n## License\n\n```\nx\n```\n").ok).toBe(false);
  });

  it("accepts a code block under a deeper heading inside the section", () => {
    expect(readmeIsRunnable("## Usage\n\n### Windows\n\n```\nrun.bat\n```\n").ok).toBe(true);
  });

  it("ignores headings written inside a code block", () => {
    expect(readmeIsRunnable("```\n## Usage\n```\n").ok).toBe(false);
  });
});

describe("buildPlan and deliveryDecision", () => {
  const builds = { android: { command: "make apk", artifacts: ["app.apk"] } };

  it("records a platform without a command as skipped, never invented", () => {
    const plan = buildPlan(["android", "ios"], builds);
    expect(plan.run.map((r) => r.platform)).toEqual(["android"]);
    expect(plan.skipped).toEqual([{ platform: "ios", reason: "skipped: no build command for ios" }]);
  });

  it("returns the builds only when tests, smoke and readme are all ok", () => {
    const plan = buildPlan(["android"], builds);
    expect(deliveryDecision({ tests: { ok: true }, smoke: { ok: true }, readme: { ok: true } }, plan).builds).toHaveLength(1);
  });

  it.each(["tests", "smoke", "readme"] as const)("runs no build when %s is not green", (failing) => {
    const steps = { tests: { ok: true }, smoke: { ok: true }, readme: { ok: true }, [failing]: { ok: false } };
    const d = deliveryDecision(steps, buildPlan(["android"], builds));
    expect(d.builds).toEqual([]);
    expect(d.reason).toContain(failing);
  });
});

describe("stack defaults", () => {
  it("flutter ships android and windows builds", () => {
    expect(defaultBuilds("flutter").android).toEqual({ command: "flutter build apk --release", artifacts: ["build/app/outputs/flutter-apk/app-release.apk"] });
    expect(defaultBuilds("flutter").windows?.command).toBe("flutter build windows --release");
  });

  it("node and unknown stacks have none", () => {
    expect(defaultBuilds("node")).toEqual({});
    expect(defaultBuilds("any")).toEqual({});
  });

  it("an explicit build wins over the default", () => {
    const merged = mergeBuilds("flutter", { android: { command: "custom", artifacts: ["a.apk"] } });
    expect(merged.android?.command).toBe("custom");
    expect(merged.windows?.command).toBe("flutter build windows --release");
  });
});
