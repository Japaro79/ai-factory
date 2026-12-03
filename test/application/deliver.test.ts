import { describe, expect, it } from "vitest";
import { deliver } from "../../src/application/deliver.ts";
import type { AuditEvent, CommandExecutor } from "../../src/application/ports.ts";
import type { DeliveryConfig } from "../../src/domain/delivery.ts";

const GOOD_README = "# Shop\n\n## Run\n\n```sh\nnpm start\n```\n";

function setup(opts: { tests?: boolean; readme?: string; existing?: string[]; smokeCode?: number; buildCode?: number } = {}) {
  const calls: string[] = [];
  const events: AuditEvent[] = [];
  const executor: CommandExecutor = {
    async run(command, _cwd, o) {
      calls.push(command);
      if (command === "smoke") return { code: opts.smokeCode ?? 0, output: "smoke out", timedOut: false, ...(o.expectOutput ? { matched: true } : {}) };
      return { code: opts.buildCode ?? 0, output: "", timedOut: false };
    },
  };
  const deps = {
    checks: { run: async () => ({ passed: opts.tests ?? true, output: "tests output" }) },
    executor,
    files: {
      exists: async (p: string) => (opts.existing ?? []).some((e) => p.replaceAll("\\", "/").endsWith(e)),
      read: async () => ("readme" in opts ? opts.readme : GOOD_README),
    },
    audit: { record: async (e: AuditEvent) => void events.push(e) },
  };
  return { calls, events, deps };
}

const delivery = (extra: Partial<DeliveryConfig> = {}): DeliveryConfig => ({
  platforms: ["android", "ios"],
  smoke: { command: "smoke", timeoutSeconds: 5 },
  readme: { path: "README.md" },
  builds: { android: { command: "build-apk", artifacts: ["out/app.apk"] } },
  ...extra,
});
const input = (d: DeliveryConfig) => ({ repoPath: "/repo/acme", delivery: d, taskId: "delivery-1" });

describe("deliver", () => {
  it("builds and audits every step when all is green, with absolute artifact paths", async () => {
    const { deps, events, calls } = setup({ existing: ["out/app.apk"] });
    const r = await deliver(input(delivery()), deps);
    expect(r.status).toBe("delivered");
    expect(calls).toEqual(["smoke", "build-apk"]);
    expect(events.map((e) => e.step)).toEqual(["delivery:tests", "delivery:smoke", "delivery:readme", "delivery:build:ios", "delivery:build:android", "delivery"]);
    expect(events.every((e) => e.taskId === "delivery-1")).toBe(true);
    expect(r.artifacts).toHaveLength(1);
    expect(r.artifacts[0]!.replaceAll("\\", "/")).toMatch(/\/repo\/acme\/out\/app\.apk$/);
    expect(JSON.stringify(events.find((e) => e.step === "delivery:build:android"))).toContain("app.apk");
    expect(events.find((e) => e.step === "delivery:build:ios")).toMatchObject({ outcome: "info", detail: "skipped: no build command for ios" });
  });

  it.each([
    ["tests", { tests: false }],
    ["smoke", { smokeCode: 1 }],
    ["readme", { readme: "# Shop\n" }],
  ])("runs no build when %s fails", async (name, opts) => {
    const { deps, events, calls } = setup({ ...opts, existing: ["out/app.apk"] });
    const r = await deliver(input(delivery()), deps);
    expect(r.status).toBe("not-ready");
    expect(calls).not.toContain("build-apk");
    expect(events.at(-1)).toMatchObject({ step: "delivery", outcome: "error" });
    expect(String(events.at(-1)!.detail)).toContain(name);
    expect(r.artifacts).toEqual([]);
  });

  it("fails the smoke step with a plain message when none is configured", async () => {
    const { deps, events } = setup();
    const r = await deliver(input(delivery({ smoke: undefined })), deps);
    expect(r.status).toBe("not-ready");
    expect(events.find((e) => e.step === "delivery:smoke")).toMatchObject({ outcome: "error", detail: "no smoke command configured in delivery.smoke" });
  });

  it("fails the readme step when the file is missing", async () => {
    const { deps, events } = setup({ readme: undefined });
    await deliver(input(delivery()), deps);
    expect(events.find((e) => e.step === "delivery:readme")).toMatchObject({ outcome: "error", detail: "README.md not found" });
  });

  it("is build-failed when an artifact is missing after the build", async () => {
    const { deps, events } = setup({ existing: [] });
    const r = await deliver(input(delivery()), deps);
    expect(r.status).toBe("build-failed");
    expect(r.artifacts).toEqual([]);
    expect(String(events.find((e) => e.step === "delivery:build:android")!.detail)).toContain("missing artifact");
  });

  it("is build-failed when the build command fails", async () => {
    const { deps } = setup({ buildCode: 2, existing: ["out/app.apk"] });
    expect((await deliver(input(delivery()), deps)).status).toBe("build-failed");
  });

  it("uses expectOutput for the smoke check when configured", async () => {
    const { deps } = setup({ smokeCode: 1, existing: ["out/app.apk"] });
    const r = await deliver(input(delivery({ smoke: { command: "smoke", timeoutSeconds: 5, expectOutput: "ready" } })), deps);
    expect(r.status).toBe("delivered");
  });
});
