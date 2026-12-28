import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DiffTooLargeError } from "./candidate.ts";
import { assess, capture, confirm, findReceipt, parseCriteria, review, type CaptureTarget, type Criterion, type Receipt } from "./flow.ts";
import { captureGate, reviewGate, runGate, UNSEALED_BLOCKED, UNSEALED_WARNING } from "./gate.ts";
import { handleHook } from "./hook.ts";
import { CheckStore, DEFAULT_GLOBAL_SETTINGS } from "./store.ts";

export interface CheckArgs {
  action?: string;
  arg?: string;
  cwd: string;
  lenses?: string;
  reason?: string;
  baseRef?: string;
  committedOnly?: boolean;
  escalateItem?: string;
  escalateReason?: string;
  consent?: string;
  scope?: string;
  lens?: string;
  file?: string;
  challenge?: boolean;
  confirm?: boolean;
  /** A file of acceptance criteria for review, one per line; a relative path is read from `cwd`. */
  criteria?: string;
  /** receipt prints the whole record as JSON instead of the summary. */
  json?: boolean;
}

export interface CheckDeps {
  settings?: string;
  stdin?: () => Promise<string>;
}

const readStdin = async () => {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
};

export const CHECK_USAGE = `factory check <action>
  assess [--base-ref <ref> --committed-only] [--escalate-item <1-6> --escalate-reason "<line>"]
      Risk tier of the current change, whether a review is due, and the consent question to ask. Read-only.
      Image contents (png, jpg, jpeg, gif, webp) stay out of the diff. A change whose git output passes 64 MB is
      refused (exit 1); with --json, as {"error":{"code":"diff_too_large",...}} on stdout.
  review --lenses security,failure,clarity,proof --reason "<what you touched and how>" --consent yes
      [--base-ref <ref> --committed-only] [--criteria <file>]
      Freeze the change and print one subagent task per lens (exit 2, outcome review_pending); only after the
      user said yes to this change. No AI is called: run each task's check-<lens> subagent, then capture it.
      --criteria takes acceptance criteria, one per line (the S# lines of a feature document, or 3 to 5 lines;
      at most 12 and 4 KB; a relative path is read from --cwd). Every lens answers each one with met, not_met
      or unproven; a criterion any lens finds not met blocks approval.
  capture --lens <lens> | --challenge | --confirm [--file <result.json>]
      Hand one subagent result back (JSON from the file, or stdin). It is validated against the task's schema and
      must echo the task's nonce; a malformed result or another task's result exits 1 and stores nothing. Prints the
      next task or the outcome. A relative --file is read from --cwd.
  confirm
      Check the one allowed correction's size, then print the check-confirmer task for its blockers.
  receipt [<identity or prefix>] [--json]
      What a seal covered: the outcome, when, the lenses, each criterion's verdicts, the blockers and the
      advisories. Without an id, the latest seal that has a receipt. --json prints the whole record. Read-only.
  mode on|off|status [--scope global|repo]
      The user's switch. Off always wins; status only reads.
  hook
      Agent session hook (reads the hook payload on stdin).`;

/** A receipt as a person reads it: the short identity and outcome first, then what the review covered. */
function summarize(r: Receipt): string {
  const lines = [`Receipt ${r.identity.slice(0, 12)}: ${r.outcome}`, `Sealed: ${r.sealedAt}`, `Lenses: ${r.lenses.join(", ")}`];
  if (r.corrects) lines.push(`Corrects: ${r.corrects.slice(0, 12)}`);
  if (r.criteria?.length) {
    lines.push("Criteria:");
    for (const c of r.criteria) {
      const verdicts = Object.entries(c.verdicts).map(([lens, v]) => `${lens} ${v!.verdict}`);
      lines.push(`  ${c.id} ${c.text}: ${verdicts.join(", ") || "no verdict"}`);
    }
  }
  lines.push(`Blockers: ${r.blockers.length}`, `Advisories: ${r.advisories.length}`, ...r.advisories.map((a) => `  - ${a.claim}`));
  return lines.join("\n");
}

/**
 * Runs one `factory check` action and returns what to print (JSON for agents) and the exit code. `stderr` is set only
 * when the stream differs from the default, which is stderr for exit code 1.
 */
export async function checkCommand(args: CheckArgs, deps: CheckDeps = {}): Promise<{ code: number; output: string; stderr?: boolean }> {
  const settings = deps.settings ?? DEFAULT_GLOBAL_SETTINGS;
  const json = (value: unknown, code = 0) => ({ code, output: JSON.stringify(value, null, 2) });
  const fail = (message: string) => ({ code: 1, output: message });
  const options = { baseRef: args.baseRef, committedOnly: args.committedOnly === true };

  try {
    switch (args.action) {
      case "hook": {
        // A hook must never break a session: unreadable input is silent, like every other hook failure.
        let payload: unknown;
        try {
          payload = JSON.parse((await (deps.stdin ?? readStdin)()) || "{}");
        } catch {
          return { code: 0, output: "" };
        }
        const out = await handleHook((payload ?? {}) as Parameters<typeof handleHook>[0], { settings });
        return { code: 0, output: out ? JSON.stringify(out) : "" };
      }
      case "mode": {
        const store = new CheckStore(args.cwd, settings);
        if (args.scope !== undefined && args.scope !== "global" && args.scope !== "repo") return fail("--scope takes global or repo.");
        if (args.arg === "on" || args.arg === "off") {
          await store.setMode(args.arg, args.scope === "repo" ? "repo" : "global");
        } else if (args.arg !== "status" && args.arg !== undefined) {
          return fail("mode takes on, off or status.");
        }
        const mode = await store.mode();
        return { code: 0, output: `Checkpoint: ${mode.on ? "on" : "off"} (decided by ${mode.decidedBy})` };
      }
      case "assess": {
        let escalate: { item: number; reason: string } | undefined;
        if (args.escalateItem !== undefined) {
          const item = Number(args.escalateItem);
          if (!Number.isInteger(item) || item < 1 || item > 6 || !args.escalateReason?.trim()) {
            return fail("--escalate-item takes 1-6 and needs --escalate-reason.");
          }
          escalate = { item, reason: args.escalateReason.trim() };
        }
        return json(await assess(args.cwd, options, new CheckStore(args.cwd, settings), escalate));
      }
      case "review": {
        if (args.consent !== "yes") return fail("review needs --consent yes: ask the user the consent question from assess first.");
        if (!args.reason?.trim()) return fail('review needs --reason "<what you touched and how>".');
        const lenses = (args.lenses ?? "").split(",").map((l) => l.trim()).filter(Boolean);
        let criteria: Criterion[] | undefined;
        if (args.criteria !== undefined) {
          const path = resolve(args.cwd, args.criteria);
          let text: string;
          try {
            text = await readFile(path, "utf8");
          } catch (error) {
            return fail(`Cannot read the criteria file ${path}: ${error instanceof Error ? error.message : String(error)}`);
          }
          criteria = parseCriteria(text);
        }
        const outcome = await review(args.cwd, { lenses, reason: args.reason, options, criteria }, new CheckStore(args.cwd, settings));
        return json(outcome, outcome.outcome === "approved" ? 0 : 2);
      }
      case "receipt": {
        const receipt = await findReceipt(new CheckStore(args.cwd, settings), args.arg);
        return args.json ? json(receipt) : { code: 0, output: summarize(receipt) };
      }
      case "capture": {
        const targets: CaptureTarget[] = [
          ...(args.lens !== undefined ? [{ lens: args.lens }] : []),
          ...(args.challenge ? [{ challenge: true as const }] : []),
          ...(args.confirm ? [{ confirm: true as const }] : []),
        ];
        if (targets.length !== 1) return fail("capture needs exactly one of --lens <lens>, --challenge or --confirm.");
        const text = args.file !== undefined ? await readResultFile(resolve(args.cwd, args.file)) : await (deps.stdin ?? readStdin)();
        const outcome = await capture(args.cwd, targets[0]!, text, new CheckStore(args.cwd, settings));
        return json(outcome, outcome.outcome === "approved" ? 0 : 2);
      }
      case "confirm": {
        const outcome = await confirm(args.cwd, new CheckStore(args.cwd, settings));
        return json(outcome, outcome.outcome === "approved" ? 0 : 2);
      }
      default:
        return { code: args.action ? 1 : 0, output: CHECK_USAGE };
    }
  } catch (error) {
    // An agent that asked for JSON parses stdout, so this error goes there as data.
    if (error instanceof DiffTooLargeError && args.json) {
      return { ...json({ error: { code: "diff_too_large", limitBytes: error.limitBytes, message: error.message } }, 1), stderr: false };
    }
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export interface GateArgs {
  action?: string;
  cwd: string;
  file?: string;
}

export interface GateDeps {
  stdin?: () => Promise<string>;
  /** The rules file used when the repository has none (default ~/.ai-factory/gate-rules.md). */
  globalRules?: string;
}

export const GATE_USAGE = `factory gate <action>
  init
      Create .factory/gate.json when missing and add the pre-commit hook, keeping any hook already there.
  review
      Freeze the staged change and print the check-gate subagent task (exit 2, outcome gate_pending): the rules and
      the staged diff of the files under review, a nonce and the result schema. No AI is called. Exit 0 when nothing
      is left to review after the patterns, or when this staged change is already sealed.
  capture [--file <result.json>]
      Hand the check-gate result back (JSON from the file, or stdin). It must match the schema and echo the task's
      nonce, and the staged change must not have moved since review. passed seals it (exit 0); failed prints the
      violations (exit 1). A relative --file is read from --cwd.
  run
      The pre-commit hook. Calls no AI: it only checks that exactly the staged change is sealed. Without a seal it
      blocks the commit (exit 1), or only warns (exit 0) when .factory/gate.json has "strict": false.`;

/** Reads a captured result from its file; a missing file is refused with a clear message instead of a raw ENOENT. */
async function readResultFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`The result file ${path} does not exist; nothing was stored.`);
    throw error;
  }
}

/** Runs one `factory gate` action (init stays in the main CLI) and returns what to print, where, and the exit code. */
export async function gateCommand(args: GateArgs, deps: GateDeps = {}): Promise<{ code: number; output: string; stderr: boolean }> {
  const json = (value: unknown, code: number) => ({ code, output: JSON.stringify(value, null, 2), stderr: false });
  try {
    switch (args.action) {
      case "review": {
        const outcome = await reviewGate(args.cwd, { globalRules: deps.globalRules });
        return json(outcome, outcome.outcome === "gate_pending" ? 2 : 0);
      }
      case "capture": {
        const text = args.file !== undefined ? await readResultFile(resolve(args.cwd, args.file)) : await (deps.stdin ?? readStdin)();
        const outcome = await captureGate(args.cwd, text);
        return json(outcome, outcome.outcome === "gate_failed" ? 1 : 0);
      }
      case "run": {
        const r = await runGate(args.cwd);
        // A missing seal is reported on stderr, whether the commit is blocked or only warned about.
        return { code: r.code, output: r.message, stderr: r.message === UNSEALED_BLOCKED || r.message === UNSEALED_WARNING };
      }
      default: {
        // Like before review and capture existed, a missing or unknown action is an error.
        const first = args.action === undefined ? "factory gate: choose an action: init, review, capture or run." : `factory gate: unknown action "${args.action}".`;
        return { code: 1, output: `${first}

${GATE_USAGE}`, stderr: true };
      }
    }
  } catch (error) {
    return { code: 1, output: error instanceof Error ? error.message : String(error), stderr: true };
  }
}
