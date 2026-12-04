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

  it("shows a spinner and the elapsed seconds while an action runs, still counting under reduced motion", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const busy = /async function busy\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(busy).toContain('el("span", "", "spin")');
    expect(busy).toContain("Math.floor((Date.now() - started) / 1000)");
    expect(busy).toContain("setInterval(draw, 1000)");
    expect(busy.match(/clearInterval\(timer\)/g)?.length).toBeGreaterThanOrEqual(3); // success, error and finally
    expect(busy).toContain("button.disabled = false");
    for (const working of ["Planificando…", "Revisando…", "Aprobando…", "Creando la app…"]) expect(script).toContain(`"${working}"`);
    expect(html).toMatch(/\.spin \{[^}]*animation: spin/);
    expect(html).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.spin \{ animation: none;/);
  });

  it("keeps Aprobar and Revisar disabled after the plan is approved, even once the action that approved it ends", () => {
    // busy() re-enables its button when the request ends; the plan locks must be applied again after that.
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const busy = /async function busy\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(busy).toMatch(/finally \{[^}]*button\.disabled = false;[^}]*syncLocks\(\);/);
    const locks = /function syncLocks\(\) \{[\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    for (const id of ["revise-go", "approve-go", "revise-text"]) expect(locks).toContain(`$("${id}").disabled = approved`);
    expect(script).toMatch(/function drawPlan\(\) \{[\s\S]*?syncLocks\(\);/);
  });

  it("offers the build form only for an approved plan, remembers parent and owner, and polls the build", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    for (const id of ["build-view", "build-name", "build-parent", "build-owner", "build-go", "build-msg", "build-progress"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("Crear y construir");
    expect(html).toMatch(/id="build-view" hidden/);
    expect(script).toContain('$("build-view").hidden = !approved');
    expect(script).toContain('"/build"');
    expect(script).toContain("{ name: $(\"build-name\").value.trim(), parent, owner }");
    expect(script).toContain('localStorage.setItem(key, value)');
    expect(script).toContain('"factory.build.parent"');
    expect(script).toContain('"factory.build.owner"');
    expect(script).toContain("setInterval(() => { if (buildActive()) refreshBuild(); }, 3000)");
    expect(script).toContain('"/api/projects/" + encodeURIComponent(plan.build.project) + "/phases"');
    expect(script).toContain("#phases-view");
  });

  it("shows the phases of a build as soon as a plan is opened, and does not offer to create an app that exists", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    // Opening a plan reads its build and phases at once, not only while a build runs.
    expect(script).toMatch(/function open\(record\) \{[^\n]*refreshBuild\(\);/);
    // Once the project folder exists, creating it again would fail: the button stays disabled.
    const locks = /function syncLocks\(\) \{[\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(locks).toContain('$("build-go").disabled = buildActive() || appExists();');
    expect(script).toContain("const appExists = () => !!plan?.build?.dir;");
  });

  it("lists a waiting phase's causes and lets the owner answer them with the retry", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    // Each cause on its own line, in the phases view and in the plan's build view.
    expect(script).toContain("function causes(ph) {");
    expect(script.match(/causes\(ph\)/g)?.length).toBeGreaterThanOrEqual(3);
    // A box for the answer, sent only with retry, and kept while the 3 s refresh runs.
    expect(script).toContain('el("textarea"');
    expect(script).toContain('decision === "retry" && answer ? { decision, answer } : { decision }');
    expect(script).toMatch(/async function loadPhases\(\) \{\r?\n    if \(!current \|\| \$\("phases-body"\)\.contains\(document\.activeElement\) && document\.activeElement\.tagName === "TEXTAREA"\) return;/);
    expect(script).toContain("area.value = drafts[key]");
  });

  it("keeps the panel script valid JavaScript", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
  });
});
