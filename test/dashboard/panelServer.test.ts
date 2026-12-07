import { get } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PanelActions } from "../../src/dashboard/actions.ts";
import { startDashboard } from "../../src/dashboard/server.ts";

const TOKEN = "k".repeat(64);
let root: string;
let stop: AbortController;
let url: string;
let calls: Array<[string, unknown]>;

const fake = (): PanelActions => {
  const rec = <T>(name: string, value: T) => (arg?: unknown) => {
    calls.push([name, arg]);
    return Promise.resolve(value);
  };
  return {
    listPlans: rec("listPlans", [{ id: "p1", platform: "pc", status: "draft", versions: 1, approvedVersion: null }]),
    getPlan: (id) => (id === "missing" ? Promise.reject(new Error(`Unknown plan "${id}".`)) : rec("getPlan", { id })(id)),
    newIdea: rec("newIdea", { id: "p1" }),
    revisePlan: rec("revisePlan", { id: "p1" }),
    approvePlan: rec("approvePlan", { id: "p1" }),
    listProjects: rec("listProjects", [{ name: "shop", repoPath: "/x/shop" }]),
    requestChange: rec("requestChange", { started: true }),
    phaseStatus: rec("phaseStatus", null),
    resolvePhase: rec("resolvePhase", { status: "pending" }),
    advisePhase: rec("advisePhase", { planId: "p1" }),
    buildApp: rec("buildApp", { started: true }),
    phasePullRequest: rec("phasePullRequest", { title: "t" }),
  } as PanelActions;
};

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url, "x-factory-token": TOKEN, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(async () => {
  calls = [];
  stop = new AbortController();
  root = await mkdtemp(join(tmpdir(), "factory-panel-"));
  await mkdir(join(root, "shop"), { recursive: true });
  await writeFile(join(root, "shop", "issue-5.jsonl"), `${JSON.stringify({ at: "2026-11-18T10:00:00Z", taskId: "issue-5", step: "intake", outcome: "ok" })}\n`);
  url = await startDashboard(async () => [{ project: "shop", dir: join(root, "shop") }], 0, { actions: fake(), token: TOKEN, signal: stop.signal });
});
afterEach(async () => {
  stop.abort();
  await rm(root, { recursive: true, force: true });
});

describe("panel server: routes", () => {
  it("binds 127.0.0.1 on a real port and keeps /api/runs and / as before", async () => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const runs = await (await fetch(`${url}/api/runs`)).json();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ project: "shop", taskId: "issue-5", key: "shop/issue-5" });
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`<meta name="factory-token" content="${TOKEN}">`);
  });

  it("never serves the token in a JSON API", async () => {
    for (const path of ["/api/runs", "/api/plans", "/api/projects"]) expect(await (await fetch(url + path)).text()).not.toContain(TOKEN);
  });

  it("serves the read routes", async () => {
    expect(await (await fetch(`${url}/api/plans`)).json()).toEqual([{ id: "p1", platform: "pc", status: "draft", versions: 1, approvedVersion: null }]);
    expect(await (await fetch(`${url}/api/plans/p1`)).json()).toEqual({ id: "p1" });
    expect(await (await fetch(`${url}/api/projects`)).json()).toEqual([{ name: "shop", repoPath: "/x/shop" }]);
    expect(await (await fetch(`${url}/api/projects/shop/phases`)).json()).toEqual({ state: null });
    expect(calls).toContainEqual(["getPlan", "p1"]);
    expect(calls).toContainEqual(["phaseStatus", "shop"]);
  });

  it("creates an idea, revises, approves, requests a change and resolves a phase", async () => {
    expect((await post("/api/ideas", { text: "a todo app", platform: "pc" })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["newIdea", { text: "a todo app", platform: "pc", dryRun: false }]);
    expect((await post("/api/ideas", { text: "x", platform: "both", dryRun: true })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["newIdea", { text: "x", platform: "both", dryRun: true }]);
    expect((await post("/api/plans/p1/revise", { text: "add login" })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["revisePlan", { id: "p1", text: "add login", dryRun: false }]);
    expect((await post("/api/plans/p1/approve", {})).status).toBe(200);
    expect(calls.at(-1)).toEqual(["approvePlan", { id: "p1", version: undefined }]);
    expect((await post("/api/plans/p1/approve", { version: 2 })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["approvePlan", { id: "p1", version: 2 }]);
    const change = await post("/api/projects/shop/requests", { text: "fix the footer" });
    expect(await change.json()).toEqual({ started: true });
    expect(calls.at(-1)).toEqual(["requestChange", { project: "shop", text: "fix the footer" }]);
    expect((await post("/api/projects/shop/phases/p2/resolve", { decision: "retry" })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["resolvePhase", { project: "shop", phaseId: "p2", decision: "retry" }]);
  });

  it("reads a waiting phase's pull request with the token, and refuses without it", async () => {
    const get = (headers: Record<string, string>) => fetch(url + "/api/projects/shop/phases/p2/pr", { headers });
    const ok = await get({ "x-factory-token": TOKEN });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ title: "t" });
    expect(calls.at(-1)).toEqual(["phasePullRequest", { project: "shop", phaseId: "p2" }]);
    for (const headers of [{} as Record<string, string>, { "x-factory-token": "0".repeat(64) }, { "x-factory-token": "" }, { "x-factory-token": TOKEN.slice(1) }]) {
      const refused = await get(headers);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "Invalid or missing token" });
    }
    // Another origin cannot read it: the token header needs a preflight, which is refused, and no reply allows CORS.
    expect((await fetch(url + "/api/projects/shop/phases/p2/pr", { method: "OPTIONS" })).status).toBe(405);
    expect(ok.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("asks for a waiting phase's advice again, with the owner's draft, and refuses a draft that is not text or too long", async () => {
    expect((await post("/api/projects/shop/phases/p2/advice", {})).status).toBe(200);
    expect(calls.at(-1)).toEqual(["advisePhase", { project: "shop", phaseId: "p2" }]);
    expect((await post("/api/projects/shop/phases/p2/advice", { draft: "sin servicios externos" })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["advisePhase", { project: "shop", phaseId: "p2", draft: "sin servicios externos" }]);
    for (const bad of [{ draft: 1 }, { draft: "x".repeat(4001) }, { other: "x" }]) expect((await post("/api/projects/shop/phases/p2/advice", bad)).status).toBe(400);
    expect((await post("/api/projects/shop/phases/p2/advice", {}, { "x-factory-token": "bad" })).status).toBe(403);
  });

  it("passes the owner's answer with a resolve, and refuses one that is not text or too long", async () => {
    expect((await post("/api/projects/shop/phases/p2/resolve", { decision: "retry", answer: "Use the official API." })).status).toBe(200);
    expect(calls.at(-1)).toEqual(["resolvePhase", { project: "shop", phaseId: "p2", decision: "retry", answer: "Use the official API." }]);
    const before = calls.length;
    for (const bad of [{ decision: "retry", answer: 1 }, { decision: "retry", answer: "x".repeat(4001) }]) expect((await post("/api/projects/shop/phases/p2/resolve", bad)).status).toBe(400);
    expect(calls.length).toBe(before);
  });

  it("starts an app build with a strict schema and the same write guards", async () => {
    const body = { name: "acme-shop", parent: "/work", owner: "acme" };
    const ok = await post("/api/plans/p1/build", body);
    expect([ok.status, await ok.json()]).toEqual([200, { started: true }]);
    expect(calls.at(-1)).toEqual(["buildApp", { id: "p1", ...body }]);
    const before = calls.length;
    for (const bad of [{}, { ...body, extra: 1 }, { ...body, name: "" }, { ...body, owner: "x".repeat(40) }, { ...body, parent: "" }]) expect((await post("/api/plans/p1/build", bad)).status).toBe(400);
    expect((await post("/api/plans/p1/build", body, { origin: "http://evil.test" })).status).toBe(403);
    expect((await post("/api/plans/p1/build", body, { "x-factory-token": "0".repeat(64) })).status).toBe(403);
    expect((await post("/api/plans/p1/build", body, { "content-type": "text/plain" })).status).toBe(415);
    expect((await fetch(`${url}/api/plans/p1/build`)).status).toBe(405);
    expect((await post("/api/plans/p1/build", { ...body, parent: "x".repeat(40 * 1024) })).status).toBe(413);
    expect(calls.length).toBe(before);
  });

  it("answers 404 for unknown routes and 400 with the message (no stack) when an action fails", async () => {
    expect((await fetch(`${url}/api/nope`)).status).toBe(404);
    expect((await post("/api/nope", {})).status).toBe(404);
    const res = await fetch(`${url}/api/plans/missing`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown plan "missing".' });
  });

  it("rejects invalid path params and inputs with 400 and never calls an action", async () => {
    const before = calls.length;
    expect((await fetch(`${url}/api/plans/..%2Fetc`)).status).toBe(400);
    expect((await fetch(`${url}/api/plans/a%20b`)).status).toBe(400);
    expect((await post("/api/projects/-bad/requests", { text: "x" })).status).toBe(400);
    expect((await post("/api/ideas", { text: "", platform: "pc" })).status).toBe(400);
    expect((await post("/api/ideas", { text: "x", platform: "tv" })).status).toBe(400);
    expect((await post("/api/ideas", { text: "x", platform: "pc", extra: 1 })).status).toBe(400);
    expect((await post("/api/ideas", "{not json")).status).toBe(400);
    expect((await post("/api/plans/p1/approve", { version: 0 })).status).toBe(400);
    expect((await post("/api/projects/shop/phases/p2/resolve", { decision: "delete" })).status).toBe(400);
    expect((await post("/api/projects/shop/requests", { text: "x".repeat(8001) })).status).toBe(400);
    expect(calls.length).toBe(before);
  });
});

describe("panel server: guards", () => {
  const valid = { text: "a todo app", platform: "pc" };
  const noCall = () => expect(calls.filter(([n]) => n === "newIdea")).toHaveLength(0);

  it("rejects a foreign Host on GET (DNS rebinding), with no data", async () => {
    const port = Number(new URL(url).port);
    for (const [path, host] of [["/api/plans", "evil.test"], ["/api/runs", `evil.test:${port}`], ["/", "127.0.0.1"]] as const) {
      const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        get({ host: "127.0.0.1", port, path, headers: { host } }, (r) => {
          let text = "";
          r.on("data", (c) => (text += c));
          r.on("end", () => resolve({ status: r.statusCode ?? 0, text }));
        }).on("error", reject);
      });
      expect(status).toBe(403);
      expect(JSON.parse(text)).toEqual({ error: "Host not allowed" });
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects a missing or foreign Origin (403) and a wrong token (403)", async () => {
    expect((await post("/api/ideas", valid, { origin: "http://evil.test" })).status).toBe(403);
    expect((await fetch(`${url}/api/ideas`, { method: "POST", headers: { "content-type": "application/json", "x-factory-token": TOKEN }, body: JSON.stringify(valid) })).status).toBe(403);
    const wrong = await post("/api/ideas", valid, { "x-factory-token": "0".repeat(64) });
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: "Invalid or missing token" });
    expect((await post("/api/ideas", valid, { "x-factory-token": "" })).status).toBe(403);
    noCall();
  });

  it("rejects wrong methods (405) and a wrong content type (415)", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) expect((await fetch(`${url}/api/plans`, { method })).status).toBe(405);
    expect((await fetch(`${url}/api/ideas`)).status).toBe(405); // a write route does not answer GET
    expect((await fetch(`${url}/api/plans`, { method: "POST", headers: { origin: url, "x-factory-token": TOKEN, "content-type": "application/json" }, body: "{}" })).status).toBe(405);
    const text = await post("/api/ideas", JSON.stringify(valid), { "content-type": "text/plain" });
    expect(text.status).toBe(415);
    expect(await text.json()).toEqual({ error: "Content-Type must be application/json" });
    noCall();
  });

  it("caps the body at 32 KB with 413", async () => {
    const big = await post("/api/ideas", JSON.stringify({ text: "x".repeat(40 * 1024), platform: "pc" }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "Request body too large" });
    noCall();
  });

  it("returns 404 for the new routes when no actions are given, and keeps the old signature working", async () => {
    const bare = await startDashboard(async () => [], 0, { signal: stop.signal });
    expect((await fetch(`${bare}/api/runs`)).status).toBe(200);
    expect((await fetch(`${bare}/api/plans`)).status).toBe(404);
    expect((await fetch(`${bare}/api/ideas`, { method: "POST", headers: { origin: bare, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
  });
});
