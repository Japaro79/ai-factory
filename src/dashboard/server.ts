import { readdir, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEFAULT_README_PATH, DEFAULT_SMOKE_TIMEOUT_SECONDS } from "../domain/delivery.ts";
import { HUMAN_DECISIONS } from "../domain/phases.ts";
import { PLATFORMS } from "../domain/plan.ts";
import type { PanelActions } from "./actions.ts";
import { summarizeRun, type AuditLine, type RunSummary } from "./runSummary.ts";
import { checkHost, checkMethod, checkWrite, MAX_BODY_BYTES, newToken, tokenMatches } from "./security.ts";

const PAGE = fileURLToPath(new URL("./page.html", import.meta.url));

export interface RunSource {
  project: string;
  dir: string;
}

/** A run as the panel sees it: its project and a key unique across projects. */
export type ProjectRun = RunSummary & { project: string; key: string };

/** Reads every `<task>.jsonl` of every project and summarizes it, newest activity first. Missing folders are skipped. */
export async function loadRuns(sources: RunSource[]): Promise<ProjectRun[]> {
  const perSource = await Promise.all(sources.map((s) => loadDir(s)));
  return perSource.flat().sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

async function loadDir({ project, dir }: RunSource): Promise<ProjectRun[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const runs = await Promise.all(
    files.map(async (f) => {
      const lines = (await readFile(join(dir, f), "utf8"))
        .split("\n")
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as AuditLine];
          } catch {
            return []; // a line being written right now
          }
        });
      // A phase run records its phase decisions ("phase:merged", "phase:waiting-human") apart from the task run of
      // the phase; the phases view shows them, and as a run they would never end.
      if (!lines.length || lines.every((l) => l.step.startsWith("phase:"))) return undefined;
      const run = summarizeRun(lines);
      return { ...run, project, key: `${project}/${run.taskId}` };
    }),
  );
  return runs.filter((r): r is ProjectRun => r !== undefined);
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const text = z.string().trim().min(1).max(8000);
const dryRun = z.boolean().default(false);

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  schema?: z.ZodType;
  /** A read that needs the page token too: it returns private content or calls out (a pull request through gh). */
  tokenRead?: true;
  // The body was already parsed by `schema`, so each route reads only the fields its schema guarantees.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(a: PanelActions, params: string[], body: any): Promise<unknown>;
}

const ROUTES: Route[] = [
  { method: "GET", pattern: /^\/api\/plans$/, run: (a) => a.listPlans() },
  { method: "GET", pattern: /^\/api\/plans\/([^/]+)$/, run: (a, [id]) => a.getPlan(id!) },
  { method: "POST", pattern: /^\/api\/ideas$/, schema: z.strictObject({ text, platform: z.enum(PLATFORMS), dryRun }), run: (a, _p, b) => a.newIdea(b) },
  { method: "POST", pattern: /^\/api\/plans\/([^/]+)\/revise$/, schema: z.strictObject({ text, dryRun }), run: (a, [id], b) => a.revisePlan({ id: id!, ...b }) },
  { method: "POST", pattern: /^\/api\/plans\/([^/]+)\/approve$/, schema: z.strictObject({ version: z.number().int().min(1).optional() }), run: (a, [id], b) => a.approvePlan({ id: id!, version: b.version }) },
  {
    method: "POST",
    pattern: /^\/api\/plans\/([^/]+)\/build$/,
    schema: z.strictObject({ name: z.string().trim().min(1).max(64), parent: z.string().trim().min(1).max(1024), owner: z.string().trim().min(1).max(39) }),
    run: (a, [id], b) => a.buildApp({ id: id!, name: b.name, parent: b.parent, owner: b.owner }),
  },
  { method: "GET", pattern: /^\/api\/projects$/, run: (a) => a.listProjects() },
  { method: "POST", pattern: /^\/api\/projects\/([^/]+)\/requests$/, schema: z.strictObject({ text }), run: (a, [project], b) => a.requestChange({ project: project!, text: b.text }) },
  { method: "GET", pattern: /^\/api\/projects\/([^/]+)\/phases$/, run: async (a, [project]) => ({ state: await a.phaseStatus(project!) }) },
  { method: "GET", pattern: /^\/api\/projects\/([^/]+)\/phases\/([^/]+)\/pr$/, tokenRead: true, run: (a, [project, phaseId]) => a.phasePullRequest({ project: project!, phaseId: phaseId! }) },
  {
    method: "POST",
    pattern: /^\/api\/projects\/([^/]+)\/phases\/([^/]+)\/resolve$/,
    schema: z.strictObject({ decision: z.enum(HUMAN_DECISIONS as [string, ...string[]]), answer: z.string().max(4000).optional() }),
    run: (a, [project, phaseId], b) => a.resolvePhase({ project: project!, phaseId: phaseId!, decision: b.decision, ...(b.answer === undefined ? {} : { answer: b.answer }) }),
  },
  {
    method: "POST",
    pattern: /^\/api\/projects\/([^/]+)\/phases\/([^/]+)\/advice$/,
    schema: z.strictObject({ draft: z.string().max(4000).optional() }),
    run: (a, [project, phaseId], b) => a.advisePhase({ project: project!, phaseId: phaseId!, ...(b.draft === undefined ? {} : { draft: b.draft }) }),
  },
];

/** A refusal that is shown to the caller as `{ error }` with its status. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Reads the JSON body up to the cap; an oversized one is drained (not stored) and refused with 413. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw new Refused(413, "Request body too large");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new Refused(400, "Body is not valid JSON");
  }
}

/** Matches a panel route, applies the write guards and the input schema, then runs the action. Throws `Refused`. */
async function panelCall(req: IncomingMessage, path: string, port: number, token: string, actions: PanelActions): Promise<unknown> {
  const matches = ROUTES.map((route) => ({ route, m: route.pattern.exec(path) })).filter((x) => x.m);
  if (!matches.length) throw new Refused(404, "not found");
  const hit = matches.find((x) => x.route.method === req.method);
  if (!hit) throw new Refused(405, "Method not allowed");
  const { route } = hit;
  if (route.method === "POST") {
    const rejected = checkWrite({ origin: header(req, "origin"), contentType: header(req, "content-type"), token: header(req, "x-factory-token") }, { port, token });
    if (rejected) throw new Refused(rejected.status, rejected.error);
  }
  if (route.tokenRead) {
    const given = header(req, "x-factory-token");
    if (!given || !tokenMatches(given, token)) throw new Refused(403, "Invalid or missing token");
  }
  const params = hit.m!.slice(1).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch {
      return "";
    }
  });
  if (params.some((p) => !NAME.test(p))) throw new Refused(400, "Invalid name or id in the path");
  let body: unknown;
  if (route.schema) {
    const parsed = route.schema.safeParse(await readJson(req));
    if (!parsed.success) throw new Refused(400, `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ")}`);
    body = parsed.data;
  }
  try {
    return await route.run(actions, params, body);
  } catch (error) {
    throw new Refused(400, error instanceof Error ? error.message : String(error));
  }
}

export interface DashboardOptions {
  /** The panel's write side. Without it only the read-only runs view is served. */
  actions?: PanelActions;
  /** The per-start token the page sends with every write; random by default. */
  token?: string;
  /** Closes the server when aborted (tests). */
  signal?: AbortSignal;
}

/**
 * Local dashboard, bound to 127.0.0.1 (port 0 picks a free one; the returned URL has the real port). `sources` is asked
 * on every request, so newly registered projects show up live. The panel routes exist only when `options.actions` is given.
 */
export function startDashboard(sources: () => Promise<RunSource[]>, port: number, options: DashboardOptions = {}): Promise<string> {
  const token = options.token ?? newToken();
  const { actions } = options;
  let bound = port;
  const server = createServer(async (req, res) => {
    try {
      const rejected = checkHost(header(req, "host"), bound) ?? checkMethod(req.method);
      if (rejected) return send(res, rejected.status, { error: rejected.error });
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "GET" && path === "/api/runs") return send(res, 200, await loadRuns(await sources()));
      if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        const page = (await readFile(PAGE, "utf8")).replace("<head>", `<head>\n<meta name="factory-token" content="${token}">\n<meta name="factory-smoke-timeout" content="${DEFAULT_SMOKE_TIMEOUT_SECONDS}">\n<meta name="factory-readme-path" content="${DEFAULT_README_PATH}">`);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(page);
        return;
      }
      if (!actions || !path.startsWith("/api/")) return send(res, 404, { error: "not found" });
      send(res, 200, await panelCall(req, path, bound, token, actions));
    } catch (error) {
      if (error instanceof Refused) send(res, error.status, { error: error.message });
      else send(res, 500, { error: "internal error" });
    }
  });
  options.signal?.addEventListener("abort", () => {
    server.close();
    server.closeAllConnections();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      bound = (server.address() as { port: number }).port;
      resolve(`http://127.0.0.1:${bound}`);
    });
  });
}
