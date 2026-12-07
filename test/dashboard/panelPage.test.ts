import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDashboard } from "../../src/dashboard/server.ts";
import { DEFAULT_README_PATH, DEFAULT_SMOKE_TIMEOUT_SECONDS } from "../../src/domain/delivery.ts";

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

  it("puts plans, projects and runs in a side navigation before the detail", () => {
    const side = html.slice(html.indexOf('<aside class="side" id="side"'), html.indexOf("</aside>"));
    for (const id of ["side-new", "plan-list", "side-projects", "side-runs", "side-toggle"]) {
      expect(side).toContain(`id="${id}"`);
    }
    expect(html.indexOf('id="side"')).toBeLessThan(html.indexOf('id="view"'));
    expect(html.indexOf('id="side"')).toBeLessThan(html.indexOf('id="new-idea"'));
  });

  it("shows one view at a time, chosen from the side navigation", () => {
    expect(html).toMatch(/<div class="app" id="app" data-view="idea">/);
    for (const view of ["idea", "plan", "project", "run"]) {
      expect(html).toContain(`[data-view="${view}"]`);
    }
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(script).toContain('setView("plan")');
    expect(script).toContain('setView("project")');
  });

  it("folds the side navigation while a run is shown so the assembly line keeps its width", () => {
    expect(html).toContain(".side.mini");
    expect(html).toMatch(/classList\.toggle\("mini"/);
  });

  it("picks runs only from the side navigation, with no run switcher in the top bar", () => {
    expect(html).not.toContain('id="switch"');
    expect(html).not.toContain('id="menu"');
    expect(html).not.toContain('role="menuitem"');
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
    expect(script).toMatch(/async function loadPhases\(force\) \{\r?\n    if \(!current \|\| \$\("phases-body"\)\.contains\(document\.activeElement\) && document\.activeElement\.tagName === "TEXTAREA"\) return;/);
    expect(script).toContain("area.value = drafts[key]");
  });

  it("shows a waiting phase's pull request in the panel as plain text, and keeps it open across refreshes", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const view = /function prView\(d\) \{[\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(view).not.toBe("");
    expect(view).not.toContain("innerHTML");
    expect(view).toContain("d.headSha !== d.reviewedSha");
    expect(view).toContain("d.diffTruncated");
    expect(script).toContain('el("button", open ? "Ocultar la PR" : "Ver la PR")');
    expect(script).toContain('"/phases/" + encodeURIComponent(ph.id) + "/pr"');
    // The 3 s refresh pauses while a view is open; the owner's own actions still refresh.
    // Scoped to the project on screen, and a view whose phase is no longer waiting is dropped, so the refresh resumes.
    expect(script).toContain('if (!force && Object.entries(prViews).some(([k, v]) => v.open && k.startsWith(current + "/"))) return;');
    expect(script).toContain('if (k.startsWith(current + "/") && !waiting.has(k)) delete prViews[k];');
    expect(script).toContain("setInterval(loadPhases, 3000)");
  });

  it("shows a waiting phase's advice as choices, the recommended one marked, rendered only with textContent", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const box = /function adviceBox\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(box).toContain('input.type = "radio"');
    expect(box).toContain("i === d.recommended");
    expect(box).toContain('" (recomendada)"');
    expect(box).toContain("o.tradeoffs");
    expect(box).toContain("o.why");
    expect(box).toContain("O escribe tu propia respuesta abajo.");
    // No advice (or a failed call): the plain causes and the answer box stay, with a note.
    expect(box).toContain("ph.adviceError");
    // A failed re-ask keeps the earlier advice: the note shows above it, not instead of it.
    expect(box).toMatch(/if \(ph\.adviceError\) box\.append\([\s\S]*?if \(!ph\.advice\) return box;/);
    expect(box).toContain("Se muestra el consejo anterior.");
    expect(box).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    expect(script).toContain("row.append(adviceBox(ph, key, area), area);");
  });

  it("fills the answer box from the chosen options and keeps choices and drafts across the 3 s refresh", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const fn = /function adviceText\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    const adviceText = new Function(`${fn}; return adviceText;`)() as (a: unknown, p: Record<number, number>) => string;
    const advice = {
      decisions: [
        { question: "¿Qué traductor?", options: [{ label: "Opus-MT", tradeoffs: "local", why: "sin conexión" }, { label: "Bergamot", tradeoffs: "viejo", why: "abandonado" }], recommended: 0 },
        { question: "¿Dividir la fase?", options: [{ label: "Sí", tradeoffs: "más PRs", why: "cabe en el límite" }, { label: "No", tradeoffs: "un PR grande", why: "más rápido" }], recommended: 0 },
      ],
    };
    expect(adviceText(advice, { 0: 0, 1: 1 })).toBe("¿Qué traductor? → Opus-MT (sin conexión)\n¿Dividir la fase? → No (más rápido)");
    expect(adviceText(advice, { 1: 0 })).toBe("¿Dividir la fase? → Sí (cabe en el límite)");
    expect(adviceText(advice, {})).toBe("");
    // A pick left from older advice that has fewer options is ignored, never a crash.
    expect(adviceText(advice, { 0: 3 })).toBe("");
    // Choices belong to one piece of advice: new advice or a decision starts them over.
    expect(script).toContain("picks[key]?.at === ph.advice.at");
    expect(script).toMatch(/delete drafts\[key\];\s*delete picks\[key\];/);
    const box = /function adviceBox\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    // Choosing fills the answer box and the draft, which the owner can still edit before "Repetir con mi respuesta".
    expect(box).toContain("area.value = drafts[key] = adviceText(ph.advice, picked)");
    expect(box).toContain("picks[key]");
    expect(script).toContain("const picks = {};");
  });

  it("asks for the advice again with the owner's draft", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(script).toContain('"Pedir consejo otra vez"');
    expect(script).toContain('"/advice", draft ? { draft } : {}');
    expect(script).toContain('"Preparando el consejo…"');
    expect(script).toContain("delete picks[key]");
  });

  it("carries the delivery defaults from the schema constants in two metas", () => {
    expect(html).toContain(`<meta name="factory-smoke-timeout" content="${DEFAULT_SMOKE_TIMEOUT_SECONDS}">`);
    expect(html).toContain(`<meta name="factory-readme-path" content="${DEFAULT_README_PATH}">`);
    expect(html).toContain(`<meta name="factory-token" content="${TOKEN}">`);
  });

  it("shows the delivery proposal as plain text lines, with the defaults taken from the page", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    const fn = /function deliveryLines\([\s\S]*?\r?\n  \}\r?\n/.exec(script)?.[0] ?? "";
    expect(fn).not.toBe("");
    expect(fn).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    const deliveryLines = new Function(`${fn}; return deliveryLines;`)() as (d: unknown, defaults: { timeoutSeconds: number; readmePath: string }) => string[];
    const defaults = { timeoutSeconds: 60, readmePath: "README.md" };
    expect(
      deliveryLines(
        {
          platforms: ["windows", "linux"],
          smoke: { command: "npm start", timeoutSeconds: 30, expectOutput: "ready on \\d+" },
          readme: { path: "docs/RUN.md" },
          builds: { windows: { command: "npm run dist", artifacts: ["dist/app.exe", "dist/app.msi"] }, linux: { command: "npm run dist:linux", artifacts: ["dist/app.AppImage"] } },
        },
        defaults,
      ),
    ).toEqual([
      "Plataformas: windows, linux",
      "Prueba de arranque: npm start (límite 30 s, salida esperada: ready on \\d+)",
      "README: docs/RUN.md",
      "Compilación windows: npm run dist → dist/app.exe, dist/app.msi",
      "Compilación linux: npm run dist:linux → dist/app.AppImage",
    ]);
    expect(deliveryLines({}, defaults)).toEqual(["Plataformas: ninguna", "Prueba de arranque: ninguna"]);
    expect(deliveryLines({ platforms: [], smoke: { command: "npm start" }, readme: { path: "README.md" }, builds: {} }, { timeoutSeconds: 45, readmePath: "README.md" })).toEqual([
      "Plataformas: ninguna",
      "Prueba de arranque: npm start (límite 45 s)",
    ]);
    expect(deliveryLines({ readme: { path: "OTHER.md" } }, { timeoutSeconds: 60, readmePath: "OTHER.md" })).toEqual(["Plataformas: ninguna", "Prueba de arranque: ninguna"]);
    expect(script).toMatch(/el\("h3", "Entrega"\), list\(deliveryLines\(p\.delivery, DELIVERY_DEFAULTS\)\)/);
    // The defaults come only from the metas the server injects, never from a literal in the page.
    expect(script).toContain(`document.querySelector('meta[name="factory-smoke-timeout"]')`);
    expect(script).toContain(`document.querySelector('meta[name="factory-readme-path"]')`);
  });

  it("keeps the panel script valid JavaScript", () => {
    const script = /<script id="panel-script">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
  });
});
