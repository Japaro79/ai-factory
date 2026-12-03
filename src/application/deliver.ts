import { isAbsolute, join } from "node:path";
import { buildPlan, deliveryDecision, readmeIsRunnable, type DeliveryConfig, type Platform } from "../domain/delivery.ts";
import type { AuditLog, CheckRunner, CommandExecutor, FileProbe } from "./ports.ts";

export interface DeliveryStep {
  name: string;
  outcome: "ok" | "error" | "info";
  detail: string;
}

export interface DeliveryResult {
  status: "delivered" | "not-ready" | "build-failed";
  steps: DeliveryStep[];
  /** Absolute paths of the artifacts every build produced. */
  artifacts: string[];
}

/** Builds can be slow (an APK from scratch); they get a fixed generous limit. */
const BUILD_TIMEOUT_MS = 30 * 60_000;

/**
 * The deterministic delivery step: tests, smoke check and README must all be green before any installable is built.
 * Every step is audited with its result and, for builds, the absolute artifact paths. No AI is involved.
 */
export async function deliver(
  input: { repoPath: string; delivery: DeliveryConfig; taskId: string },
  deps: { checks: CheckRunner; executor: CommandExecutor; files: FileProbe; audit: AuditLog },
): Promise<DeliveryResult> {
  const { repoPath, delivery, taskId } = input;
  const steps: DeliveryStep[] = [];
  const artifacts: string[] = [];
  const record = async (name: string, outcome: DeliveryStep["outcome"], detail: string) => {
    steps.push({ name, outcome, detail });
    await deps.audit.record({ taskId, step: name, outcome, detail });
  };
  const abs = (p: string) => (isAbsolute(p) ? p : join(repoPath, p));

  const tests = await deps.checks.run({ path: repoPath, branch: "", baseRef: "" });
  await record("delivery:tests", tests.passed ? "ok" : "error", tests.output);

  let smokeOk = false;
  if (!delivery.smoke) {
    await record("delivery:smoke", "error", "no smoke command configured in delivery.smoke");
  } else {
    const expect = delivery.smoke.expectOutput ? new RegExp(delivery.smoke.expectOutput) : undefined;
    const run = await deps.executor.run(delivery.smoke.command, repoPath, { timeoutMs: delivery.smoke.timeoutSeconds * 1000, expectOutput: expect });
    smokeOk = expect ? run.matched === true : run.code === 0 && !run.timedOut;
    const why = run.timedOut ? "timed out" : expect ? (smokeOk ? "output matched" : `output did not match ${delivery.smoke.expectOutput}`) : `exit ${run.code}`;
    await record("delivery:smoke", smokeOk ? "ok" : "error", `${delivery.smoke.command}: ${why}\n${run.output.trim()}`.trim());
  }

  const text = await deps.files.read(abs(delivery.readme.path));
  const readme = text === undefined ? { ok: false, reason: `${delivery.readme.path} not found` } : readmeIsRunnable(text);
  await record("delivery:readme", readme.ok ? "ok" : "error", readme.reason);

  const plan = buildPlan(delivery.platforms, delivery.builds);
  const decision = deliveryDecision({ tests: { ok: tests.passed }, smoke: { ok: smokeOk }, readme }, plan);
  if (decision.reason) {
    await record("delivery", "error", decision.reason);
    return { status: "not-ready", steps, artifacts };
  }

  let failed = false;
  for (const { platform, reason } of plan.skipped) await record(`delivery:build:${platform}`, "info", reason);
  for (const { platform, build } of decision.builds) {
    failed = !(await buildOne(platform, build)) || failed;
  }
  await record("delivery", failed ? "error" : "ok", failed ? "build failed" : `delivered: ${artifacts.length} artifact path(s)`);
  return { status: failed ? "build-failed" : "delivered", steps, artifacts };

  async function buildOne(platform: Platform, build: { command: string; artifacts: string[] }): Promise<boolean> {
    const run = await deps.executor.run(build.command, repoPath, { timeoutMs: BUILD_TIMEOUT_MS });
    const paths = build.artifacts.map(abs);
    const missing: string[] = [];
    for (const path of paths) if (!(await deps.files.exists(path))) missing.push(path);
    const ok = run.code === 0 && !run.timedOut && missing.length === 0;
    if (ok) artifacts.push(...paths);
    const why = run.timedOut ? "timed out" : run.code !== 0 ? `exit ${run.code}` : missing.length ? `missing artifact(s): ${missing.join(", ")}` : "built";
    await record(`delivery:build:${platform}`, ok ? "ok" : "error", `${build.command}: ${why}; artifacts: ${paths.join(", ")}`);
    return ok;
  }
}
