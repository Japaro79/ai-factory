/** An app plan: pure types and the rules that keep it consistent. No I/O; the planner and the store are ports. */

import { DEFAULT_README_PATH, DEFAULT_SMOKE_TIMEOUT_SECONDS, type DeliveryInput, type Platform as DeliveryPlatform } from "./delivery.ts";

export const PLATFORMS = ["pc", "mobile", "both"] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface Plan {
  summary: string;
  platform: Platform;
  /** The stack is justified by the planner; the user never picks it. */
  stack: { name: string; reason: string };
  features: { name: string; description: string }[];
  data: { name: string; fields: string[] }[];
  phases: { id: string; title: string; goal: string; tasks: string[] }[];
  risks: string[];
  /** The delivery section the planner proposes; `factory create` writes it into the project config. Absent in older plans. */
  delivery?: DeliveryInput;
}

export interface PlanVersion {
  version: number;
  plan: Plan;
  /** The idea for v1, the user's feedback text for later versions. */
  request: string;
  createdAt: string;
}

export interface PlanRecord {
  id: string;
  idea: string;
  platform: Platform;
  status: "draft" | "approved";
  versions: PlanVersion[];
  approvedVersion?: number;
}

export function isPlatform(value: unknown): value is Platform {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value);
}

/** A file-safe id: UTC timestamp plus a short slug of the idea. */
export function planId(idea: string, now: Date): string {
  const stamp = now.toISOString().replace(/\.\d+Z$/, "").replace(/[-:]/g, "").replace("T", "-");
  const slug = idea
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  return `${stamp}-${slug || "plan"}`;
}

/** Throws a clear error when a plan cannot be stored; `platform` is the one the user asked for. */
export function validatePlan(plan: Plan, platform?: Platform): void {
  if (plan.phases.length === 0) throw new Error("Invalid plan: it has no phases.");
  const seen = new Set<string>();
  for (const phase of plan.phases) {
    if (seen.has(phase.id)) throw new Error(`Invalid plan: duplicate phase id "${phase.id}".`);
    seen.add(phase.id);
  }
  if (platform !== undefined && plan.platform !== platform) {
    throw new Error(`Invalid plan: it targets "${plan.platform}" but the requested platform is "${platform}".`);
  }
  if (plan.delivery) validateDelivery(plan.delivery);
}

/** An artifact must stay inside the repository: relative, with no drive, no leading slash and no `..` segment. */
const insideRepository = (path: string) => path.trim() !== "" && !/^([\\/~]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).includes("..");

/**
 * Control (C0, C1, CR, LF, TAB, NUL) and format characters (zero width, bidi overrides, BOM), every separator but the plain space
 * (no-break and other spaces, line and paragraph separators), default-ignorable characters (Hangul fillers) and the Braille blank:
 * what is shown must be what runs.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;

/** Refuses text a reader could see differently from what runs. The one check for every delivery command, pattern and path. */
function plainText(text: string, what: string): void {
  if (HIDDEN.test(text)) throw new Error(`Invalid plan: the delivery ${what} contains a control or invisible character.`);
}

function validateDelivery(delivery: DeliveryInput): void {
  if (delivery.smoke) {
    plainText(delivery.smoke.command, "smoke command");
    if (delivery.smoke.command.trim() === "") throw new Error("Invalid plan: the delivery smoke command is empty.");
    plainText(delivery.smoke.expectOutput ?? "", "smoke expected output");
    if (delivery.smoke.expectOutput) {
      try {
        new RegExp(delivery.smoke.expectOutput);
      } catch (error) {
        throw new Error(`Invalid plan: the delivery smoke expected output is not a valid regular expression: ${(error as Error).message}`);
      }
    }
  }
  if (delivery.readme) {
    plainText(delivery.readme.path, "readme path");
    if (!insideRepository(delivery.readme.path)) throw new Error(`Invalid plan: the delivery readme path "${delivery.readme.path}" must be a path inside the repository.`);
  }
  for (const [platform, build] of Object.entries(delivery.builds ?? {})) {
    if (!(delivery.platforms ?? []).includes(platform as DeliveryPlatform)) {
      throw new Error(`Invalid plan: the delivery has a build for "${platform}" but it is not in its platforms.`);
    }
    plainText(build.command, `build command for "${platform}"`);
    if (build.command.trim() === "") throw new Error(`Invalid plan: the delivery build command for "${platform}" is empty.`);
    for (const artifact of build.artifacts) {
      plainText(artifact, `artifact for "${platform}"`);
      if (!insideRepository(artifact)) {
        throw new Error(`Invalid plan: the delivery artifact "${artifact}" for "${platform}" must be a path inside the repository.`);
      }
    }
  }
}

export function latestVersion(record: PlanRecord): PlanVersion {
  return record.versions[record.versions.length - 1]!;
}

export function findVersion(record: PlanRecord, version: number): PlanVersion | undefined {
  return record.versions.find((v) => v.version === version);
}

/** Returns a new record with the plan appended as the next version; an approved plan is frozen. */
export function addVersion(record: PlanRecord, plan: Plan, request: string, now: Date): PlanRecord {
  if (record.status === "approved") throw new Error(`Plan ${record.id} is already approved; it cannot be revised.`);
  const next = record.versions.length + 1;
  return { ...record, versions: [...record.versions, { version: next, plan, request, createdAt: now.toISOString() }] };
}

/** Approves one version (the latest by default). */
export function approve(record: PlanRecord, version?: number): PlanRecord {
  if (record.status === "approved") throw new Error(`Plan ${record.id} is already approved (v${record.approvedVersion}).`);
  const target = version ?? latestVersion(record).version;
  if (!findVersion(record, target)) throw new Error(`Plan ${record.id} has no version ${target}.`);
  return { ...record, status: "approved", approvedVersion: target };
}

const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`) : ["- none"]);

/** The human-readable file of one version (v<N>.md). */
export function renderPlanMarkdown(record: PlanRecord, version: number): string {
  const v = findVersion(record, version);
  if (!v) throw new Error(`Plan ${record.id} has no version ${version}.`);
  const p = v.plan;
  return [
    `# Plan ${record.id} - v${v.version}`,
    "",
    `Platform: ${p.platform}`,
    `Created: ${v.createdAt}`,
    `Request: ${v.request.replace(/\s*\n\s*/g, " ")}`,
    "",
    "## Summary",
    "",
    p.summary,
    "",
    "## Stack",
    "",
    `${p.stack.name}: ${p.stack.reason}`,
    "",
    "## Features",
    "",
    ...(p.features.length ? p.features.map((f) => `- ${f.name}: ${f.description}`) : ["- none"]),
    "",
    "## Data",
    "",
    ...(p.data.length ? p.data.map((d) => `- ${d.name}: ${d.fields.join(", ")}`) : ["- none"]),
    "",
    "## Phases",
    "",
    ...p.phases.flatMap((ph) => [`### ${ph.id}. ${ph.title}`, "", ph.goal, "", ...list(ph.tasks), ""]),
    "## Risks",
    "",
    ...list(p.risks),
    "",
    ...(p.delivery ? deliverySection(p.delivery) : []),
  ].join("\n");
}

/** Inline code that survives backticks inside the text: the fence is one longer than the longest run in it. */
function code(text: string): string {
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return fence.length === 1 ? `${fence}${text}${fence}` : `${fence} ${text} ${fence}`;
}

/** What the owner reads before approving: exactly the commands that would run and the files they must produce. */
function deliverySection(d: DeliveryInput): string[] {
  const { smoke } = d;
  const smokeLine = smoke
    ? `Smoke: ${code(smoke.command)} (timeout ${smoke.timeoutSeconds ?? DEFAULT_SMOKE_TIMEOUT_SECONDS}s${smoke.expectOutput ? `, expected output: ${code(smoke.expectOutput)}` : ""})`
    : "Smoke: none";
  const builds = Object.entries(d.builds ?? {}).map(([platform, b]) => `- ${platform}: ${code(b.command)} produces ${b.artifacts.map(code).join(", ")}`);
  const readme = d.readme && d.readme.path !== DEFAULT_README_PATH ? [`Readme: ${code(d.readme.path)}`] : [];
  return ["## Delivery", "", `Platforms: ${d.platforms?.length ? d.platforms.join(", ") : "none"}`, smokeLine, ...readme, "Builds:", ...(builds.length ? builds : ["- none"]), ""];
}
