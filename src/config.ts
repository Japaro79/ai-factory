import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_README_PATH, DEFAULT_SMOKE_TIMEOUT_SECONDS, mergeBuilds, PLATFORMS, type DeliveryConfig } from "./domain/delivery.ts";

const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

/** Which AI runs a role. */
export type ProviderName = "claude" | "codex";

/** The provider a role's settings name. Claude is the default, so a config without any provider behaves as before. */
export const providerOf = (settings: { provider?: ProviderName }): ProviderName => settings.provider ?? "claude";

/** The builder writes files; only Claude runs it. The spec writer, the reviewers and the lesson writer only read. */
const writerOnlyClaude = (role: string) =>
  `codex is supported for the spec writer, reviewers and the lesson writer only; set provider to "claude" for ${role}`;

// Optional, not defaulted: a config written in code (`factory init`) stays valid without naming a provider.
const claudeSettings = z.object({
  provider: z.literal("claude").optional(),
  model: z.string(),
  effort: effort.default("high"),
  maxTurns: z.number().int().positive(),
});

/**
 * Codex picks its own default model when none is set. `effort` is passed as its reasoning effort. `codex exec` has no
 * turn limit, so `maxTurns` is refused (loadConfig names the role) instead of being accepted and ignored.
 */
const codexSettings = z.object({
  provider: z.literal("codex"),
  model: z.string().optional(),
  effort: effort.optional(),
  maxTurns: z.never().optional(),
  /** Codex's sandbox limits writes only; the role runs only when this is set, accepting that it can read any file. */
  allowUnconfinedReads: z.boolean().optional(),
});

/** Settings of a read-only role (a reviewer, the lesson writer), which may run on either provider. */
const readOnlyRoleSettings = z.union([claudeSettings, codexSettings]);

const DEFAULT_LESSON_WRITER = { model: "claude-sonnet-5-5", effort: "medium", maxTurns: 4 } as const;

const buildSpec = z.object({ command: z.string().min(1), artifacts: z.array(z.string().min(1)) });

/** Optional: a project without `delivery` behaves exactly as before. Shared with the plan, which proposes the same section. */
export const deliverySchema = z.object({
  platforms: z.array(z.enum(PLATFORMS)).default([]),
  smoke: z
    .object({
      command: z.string().min(1),
      timeoutSeconds: z.number().positive().default(DEFAULT_SMOKE_TIMEOUT_SECONDS),
      /** Regex; when set the command may keep running: success once its output matches, then it is stopped. */
      expectOutput: z.string().optional(),
    })
    .optional(),
  readme: z.object({ path: z.string().default(DEFAULT_README_PATH) }).default({ path: DEFAULT_README_PATH }),
  builds: z.partialRecord(z.enum(PLATFORMS), buildSpec).default({}),
});

export const configSchema = z.object({
  target: z.object({
    /** Local clone of the target repository. Relative paths resolve against the config file. */
    repoPath: z.string(),
    /** GitHub "owner/name". */
    githubRepo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    baseBranch: z.string().default("main"),
    /** Docs the agents must read before deciding anything (the factory "brain"). */
    brain: z.array(z.string()).min(1),
    /** Directories agents may read but never write (package cache, SDK sources). Supports ${ENV_VAR}. */
    readOnlyPaths: z.array(z.string()).default([]),
    /** Stack of the project ("node", "flutter", …); ranks lessons from the global memory. */
    stack: z.string().default("any"),
  }),
  intake: z.object({
    label: z.string().default("factory"),
  }),
  checks: z.object({
    /** Shell commands run in the worktree after each build round; all must exit 0. */
    commands: z.array(z.string()).min(1),
    timeoutMinutes: z.number().positive().default(20),
  }),
  builder: claudeSettings.extend({
    /** Bash permission rules the builder may use, e.g. "Bash(flutter test:*)". Everything else is denied. */
    allowedBash: z.array(z.string()),
  }),
  specWriter: readOnlyRoleSettings,
  reviewers: z.object({
    security: readOnlyRoleSettings,
    ux: readOnlyRoleSettings,
    ui: readOnlyRoleSettings,
    code: readOnlyRoleSettings,
  }),
  /** Global technical memory shared by every project. */
  memory: z
    .object({
      enabled: z.boolean().default(true),
      lessonWriter: readOnlyRoleSettings.default(DEFAULT_LESSON_WRITER),
    })
    .default({ enabled: true, lessonWriter: DEFAULT_LESSON_WRITER }),
  limits: z.object({
    maxRounds: z.number().int().min(1).max(5).default(3),
    maxCostUsd: z.number().positive().default(15),
  }),
  delivery: deliverySchema.optional(),
  risk: z.object({
    highRiskPaths: z.array(z.object({ pattern: z.string(), reason: z.string() })),
    maxLowRiskChangedLines: z.number().int().positive(),
    testPathPatterns: z.array(z.string()),
  }),
});

export type FactoryConfig = z.infer<typeof configSchema>;

/** The delivery settings with the stack's default builds filled in; an explicit build for a platform wins. */
export function resolveDelivery(config: FactoryConfig): DeliveryConfig {
  const delivery = deliverySchema.parse(config.delivery ?? {});
  return { ...delivery, builds: mergeBuilds(config.target.stack, delivery.builds) };
}

export async function loadConfig(path: string): Promise<FactoryConfig> {
  const absolute = resolve(path);
  const raw = JSON.parse(await readFile(absolute, "utf8"));
  refuseCodexWriters(raw);
  refuseCodexMaxTurns(raw);
  refuseUnconfinedReads(raw);
  const config = configSchema.parse(raw);
  if (!isAbsolute(config.target.repoPath)) {
    config.target.repoPath = resolve(absolute, "..", config.target.repoPath);
  }
  config.target.readOnlyPaths = config.target.readOnlyPaths.map((p) => resolve(expandEnv(p)));
  return config;
}

/**
 * Refuses a non-Claude provider on the builder with one plain message, before the schema reports less useful
 * errors about the same settings (a model it would otherwise require, for example). The schema accepts only claude there.
 */
function refuseCodexWriters(raw: unknown): void {
  for (const role of ["builder"] as const) {
    const provider = (raw as Record<string, { provider?: unknown } | undefined> | null)?.[role]?.provider;
    // A plain Error, not ProviderSettingsRefused: `poll` stops here as it always did, instead of skipping the project.
    if (provider === "codex") throw new Error(writerOnlyClaude(role));
  }
}

/** Refuses `maxTurns` on a role that runs on codex, which has no such limit, naming the role and the fix. */
function refuseCodexMaxTurns(raw: unknown): void {
  const root = raw as { specWriter?: unknown; reviewers?: Record<string, unknown>; memory?: { lessonWriter?: unknown } } | null;
  const roles: [string, unknown][] = [
    ["specWriter", root?.specWriter],
    ...Object.entries(root?.reviewers ?? {}).map(([lens, settings]): [string, unknown] => [`reviewers.${lens}`, settings]),
    ["memory.lessonWriter", root?.memory?.lessonWriter],
  ];
  for (const [role, settings] of roles) {
    const s = settings as { provider?: unknown; maxTurns?: unknown } | null | undefined;
    if (s?.provider === "codex" && s.maxTurns !== undefined) throw new ProviderSettingsRefused(`codex has no maxTurns setting; remove maxTurns from ${role}`);
  }
}

/** A refused provider setting (maxTurns on codex, no unconfined-reads opt-in, ...); `poll` skips the project that raises it. Codex on a writing role is a plain Error that stops `poll`. */
export class ProviderSettingsRefused extends Error {}

/**
 * A codex role runs only with `"allowUnconfinedReads": true` on its own settings: codex can read any file of the user
 * (its sandbox limits writes only) and the factory's `readOnlyPaths` do not apply to it. The setting is refused on any
 * other role, so it never reaches the Claude ones.
 */
function refuseUnconfinedReads(raw: unknown): void {
  const root = raw as {
    builder?: unknown;
    specWriter?: unknown;
    reviewers?: Record<string, unknown>;
    memory?: { enabled?: unknown; lessonWriter?: unknown };
  } | null;
  const roles: [string, unknown][] = [
    ["builder", root?.builder],
    ["specWriter", root?.specWriter],
    ...Object.entries(root?.reviewers ?? {}).map(([lens, settings]): [string, unknown] => [`reviewers.${lens}`, settings]),
    ...(root?.memory?.enabled === false ? [] : ([["memory.lessonWriter", root?.memory?.lessonWriter]] as [string, unknown][])),
  ];
  for (const [role, settings] of roles) {
    const s = settings as { provider?: unknown; allowUnconfinedReads?: unknown } | null | undefined;
    if (s?.provider === "codex") {
      if (s.allowUnconfinedReads !== true) {
        throw new ProviderSettingsRefused(
          `${role} runs on codex, which can read any file of your user (its sandbox limits only writes, not reads); set "allowUnconfinedReads": true on ${role} to accept that, or use provider "claude"`,
        );
      }
    } else if (s !== null && typeof s === "object" && "allowUnconfinedReads" in s) {
      throw new ProviderSettingsRefused(`allowUnconfinedReads is supported on codex roles only; remove it from ${role}`);
    }
  }
}

/** Expands ${VAR} references; an unset variable is an error so a path never silently becomes "/". */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const v = env[name];
    if (v === undefined) throw new Error(`environment variable ${name} is not set (used in "${value}")`);
    return v;
  });
}
