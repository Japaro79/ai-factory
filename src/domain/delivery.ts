/** Pure delivery rules: when an app is ready to ship and which installables to build. No I/O, no AI. */

export const PLATFORMS = ["windows", "android", "ios", "linux", "macos", "web"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** The one source of the delivery defaults: the config schema, the plan renderer and the panel page all use these. */
export const DEFAULT_SMOKE_TIMEOUT_SECONDS = 60;
export const DEFAULT_README_PATH = "README.md";

export interface BuildSpec {
  command: string;
  /** Paths relative to the repository that must exist after the build. */
  artifacts: string[];
}

export interface DeliveryConfig {
  platforms: Platform[];
  smoke?: { command: string; timeoutSeconds: number; expectOutput?: string };
  readme: { path: string };
  builds: Partial<Record<Platform, BuildSpec>>;
}

/** What the config file may contain: every part is optional. */
export type DeliveryInput = Partial<Omit<DeliveryConfig, "smoke" | "readme">> & {
  smoke?: DeliveryConfig["smoke"];
  readme?: DeliveryConfig["readme"];
};

/** Build commands a stack ships with. Only stacks with a well-known installable build are listed. */
const STACK_BUILDS: Record<string, Partial<Record<Platform, BuildSpec>>> = {
  flutter: {
    android: { command: "flutter build apk --release", artifacts: ["build/app/outputs/flutter-apk/app-release.apk"] },
    windows: { command: "flutter build windows --release", artifacts: ["build/windows/x64/runner/Release"] },
  },
};

export function defaultBuilds(stack: string): Partial<Record<Platform, BuildSpec>> {
  return structuredClone(STACK_BUILDS[stack] ?? {});
}

/** Stack defaults first; whatever the project config names for a platform wins as a whole. */
export function mergeBuilds(stack: string, explicit: DeliveryConfig["builds"]): DeliveryConfig["builds"] {
  return { ...defaultBuilds(stack), ...explicit };
}

export interface ReadmeVerdict {
  ok: boolean;
  reason: string;
}

const RUN_HEADING = /run|start|getting started|usage|install/i;

/** A README is runnable when a run/start/usage/install heading holds a fenced code block before the next heading of its level or above. */
export function readmeIsRunnable(text: string): ReadmeVerdict {
  const lines = text.split(/\r?\n/);
  let fence: string | undefined;
  /** Open sections that matched the heading rule, by heading level. */
  let open: number[] = [];
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      // A block opened inside a matching section counts as soon as it opens.
      if (open.length) return { ok: true, reason: "the README has a runnable section with a code block" };
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const level = heading[1]!.length;
    open = open.filter((l) => l < level);
    if (RUN_HEADING.test(heading[2]!)) open.push(level);
  }
  return { ok: false, reason: "the README has no run/start/getting started/usage/install section with a fenced code block" };
}

export interface StepOutcome {
  ok: boolean;
}

export interface BuildPlan {
  run: { platform: Platform; build: BuildSpec }[];
  skipped: { platform: Platform; reason: string }[];
}

/** A platform without a build command is recorded as skipped; a command is never invented. */
export function buildPlan(platforms: readonly Platform[], builds: DeliveryConfig["builds"]): BuildPlan {
  const plan: BuildPlan = { run: [], skipped: [] };
  for (const platform of platforms) {
    const build = builds[platform];
    if (build) plan.run.push({ platform, build });
    else plan.skipped.push({ platform, reason: `skipped: no build command for ${platform}` });
  }
  return plan;
}

export interface DeliveryDecision {
  /** Builds to run; empty when anything before them is not green. */
  builds: BuildPlan["run"];
  reason?: string;
}

/** Builds run ONLY when tests, smoke and readme are all ok. */
export function deliveryDecision(steps: { tests: StepOutcome; smoke: StepOutcome; readme: StepOutcome }, plan: BuildPlan): DeliveryDecision {
  const failed = (["tests", "smoke", "readme"] as const).filter((name) => !steps[name].ok);
  if (failed.length) return { builds: [], reason: `not ready: ${failed.join(", ")} not green; no build was run` };
  return { builds: plan.run };
}
