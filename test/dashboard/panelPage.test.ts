import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDashboard } from "../../src/dashboard/server.ts";

const TOKEN = "p".repeat(64);
let stop: AbortController;
let html: string;

beforeEach(async () => {
  stop = new AbortController();
  const url = await startDashboard(async () => [], 0, { token: TOKEN, signal: stop.signal });
  html = await (await fetch(url)).text();
});
afterEach(() => stop.abort());

describe("panel page", () => {
  it("carries the token meta and the panel sections", () => {
    expect(html).toContain(`<meta name="factory-token" content="${TOKEN}">`);
    for (const id of ["new-idea", "plan-view", "projects-view", "phases-view", "idea-text", "idea-platform", "idea-dry", "revise-go", "approve-go", "project-list", "phases-body"]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('<option value="pc">');
    expect(html).toContain('<option value="mobile">');
    expect(html).toContain('<option value="both">');
  });

  it("keeps the runs view and its live polling", () => {
    expect(html).toContain('fetch("/api/runs"');
    expect(html).toContain("setInterval(poll, 2000)");
  });

  it("sends the token and JSON on writes and renders panel data only with textContent", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(script).toContain('"x-factory-token": TOKEN');
    expect(script).toContain('"content-type": "application/json"');
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(script).toContain("textContent");
  });

  it("loads nothing from outside in the panel section", () => {
    const panel = html.slice(html.indexOf('<section class="panel"'), html.indexOf("</main>"));
    expect(panel).not.toMatch(/https?:\/\//);
    expect(html.slice(html.indexOf('<script id="panel-script">'))).not.toMatch(/src="https?:/);
  });
});
