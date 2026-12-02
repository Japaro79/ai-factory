/** An app plan: pure types and the rules that keep it consistent. No I/O; the planner and the store are ports. */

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
  ].join("\n");
}
