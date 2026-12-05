/** What a new project starts with, decided in code from the approved plan. Pure: no I/O, no AI. */
import { findVersion, renderPlanMarkdown, validatePlan, type PlanRecord } from "./plan.ts";

export interface ScaffoldFile {
  path: string;
  content: string;
}

export interface Scaffold {
  template: "node" | "expo" | "electron" | "generic";
  files: ScaffoldFile[];
  /** Whether `.factory/project.json` can be built from these files (the generic fallback has no commands to back). */
  configurable: boolean;
}

const NAME_RULE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Throws a clear error unless the name is a file-safe folder and repository name. */
/** Device names Windows refuses as folder names, whatever the extension. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export function validateProjectName(name: string): void {
  if (!NAME_RULE.test(name) || name.length > 60 || RESERVED.test(name)) {
    throw new Error(`Invalid project name "${name}": use lowercase letters, digits and single dashes (at most 60 characters), for example "acme-shop".`);
  }
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const fence = (lines: string[]) => ["```", ...lines, "```"];

/** The stacks `factory create` has a template for, so a plan with one of them can be created and built. */
export const BUILDABLE_STACKS: readonly { name: string; use: string }[] = [
  { name: "TypeScript + Node.js", use: "command-line tools, servers and libraries" },
  { name: "TypeScript + Expo (React Native)", use: "mobile apps for Android and iOS" },
  { name: "TypeScript + Electron", use: "desktop apps for Windows, macOS and Linux" },
];

/** Whether `factory create` has a template for this stack; any other stack would get only a README and a .gitignore. */
export const isBuildableStack = (stackName: string) => templateOf(stackName) !== "generic";

function templateOf(stackName: string): Scaffold["template"] {
  const s = stackName.toLowerCase();
  if (/\b(expo|react native|react-native)\b/.test(s)) return "expo";
  if (s.includes("electron")) return "electron";
  if (/\b(typescript|node|node\.js)\b/.test(s)) return "node";
  return "generic";
}

const TS_DEV = { "@types/node": "^26.6.6", tsx: "^4.23.15", typescript: "^7.0.2", vitest: "^4.1.12" };
const TSCONFIG = {
  compilerOptions: { target: "ES2023", module: "ESNext", moduleResolution: "Bundler", strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true },
  include: ["src", "test"],
};
const INDEX_TS = (name: string) =>
  `export const appName = "${name}";\n\nexport function greet(who: string): string {\n  return \`Hello, \${who}! This is \${appName}.\`;\n}\n`;
const INDEX_TEST = `import { expect, it } from "vitest";\nimport { greet } from "../src/index.ts";\n\nit("greets by name", () => {\n  expect(greet("world")).toContain("Hello, world!");\n});\n`;

interface Template {
  files: (name: string) => ScaffoldFile[];
  run: string[];
  test: string[];
  ignore: string[];
}

const TEMPLATES: Record<Exclude<Scaffold["template"], "generic">, Template> = {
  node: {
    files: (name) => [
      { path: "package.json", content: json({ name, version: "0.1.0", private: true, type: "module", scripts: { start: "tsx src/index.ts", test: "vitest run", typecheck: "tsc --noEmit" }, devDependencies: TS_DEV }) },
      { path: "tsconfig.json", content: json(TSCONFIG) },
      { path: "src/index.ts", content: `${INDEX_TS(name)}\nconsole.log(greet("world"));\n` },
      { path: "test/index.test.ts", content: INDEX_TEST },
    ],
    run: ["npm install", "npm start"],
    test: ["npm test"],
    ignore: ["node_modules/", "dist/"],
  },
  expo: {
    files: (name) => [
      {
        path: "package.json",
        content: json({
          name,
          version: "0.1.0",
          private: true,
          main: "expo/AppEntry.js",
          scripts: { start: "expo start", android: "expo start --android", test: "vitest run", typecheck: "tsc --noEmit" },
          dependencies: { expo: "~52.0.0", react: "18.3.1", "react-native": "0.76.5" },
          devDependencies: { ...TS_DEV, "@types/react": "~18.3.12" },
        }),
      },
      { path: "app.json", content: json({ expo: { name, slug: name } }) },
      { path: "tsconfig.json", content: json({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, jsx: "react-native" } }) },
      {
        path: "App.tsx",
        content: `import { Text, View } from "react-native";\nimport { greet } from "./src/index.ts";\n\nexport default function App() {\n  return (\n    <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>\n      <Text>{greet("world")}</Text>\n    </View>\n  );\n}\n`,
      },
      { path: "src/index.ts", content: INDEX_TS(name) },
      { path: "test/index.test.ts", content: INDEX_TEST },
    ],
    run: ["npm install", "npm start"],
    test: ["npm test"],
    ignore: ["node_modules/", ".expo/", "dist/"],
  },
  electron: {
    files: (name) => [
      { path: "package.json", content: json({ name, version: "0.1.0", private: true, main: "src/main.cjs", scripts: { start: "electron .", test: "vitest run", typecheck: "tsc --noEmit" }, devDependencies: { ...TS_DEV, electron: "^33.0.0" } }) },
      { path: "tsconfig.json", content: json(TSCONFIG) },
      {
        path: "src/main.cjs",
        content: `const { app, BrowserWindow } = require("electron");\nconst path = require("node:path");\n\napp.whenReady().then(() => {\n  const win = new BrowserWindow({ width: 900, height: 600 });\n  win.loadFile(path.join(__dirname, "index.html")).then(() => console.log(${JSON.stringify(`${name} ready`)}));\n});\n\napp.on("window-all-closed", () => app.quit());\n`,
      },
      { path: "src/index.html", content: `<!doctype html>\n<html>\n  <head><meta charset="utf-8" /><title>${name}</title></head>\n  <body><h1>${name}</h1></body>\n</html>\n` },
      { path: "src/index.ts", content: INDEX_TS(name) },
      { path: "test/index.test.ts", content: INDEX_TEST },
    ],
    run: ["npm install", "npm start"],
    test: ["npm test"],
    ignore: ["node_modules/", "dist/", "out/"],
  },
};

const slugId = (id: string) => id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "phase";

/** Every file of the new project: the stack template, the README, every plan version, a spec per phase, `.factory/app.json`. */
export function scaffoldFor(record: PlanRecord, name: string): Scaffold {
  validateProjectName(name);
  if (record.status !== "approved" || record.approvedVersion === undefined) {
    throw new Error(`Plan ${record.id} is not approved yet. Approve it first: factory plan approve ${record.id}`);
  }
  const approved = findVersion(record, record.approvedVersion);
  if (!approved) throw new Error(`Plan ${record.id} has no version ${record.approvedVersion}.`);
  const plan = approved.plan;
  validatePlan(plan); // a hand-edited plan.json must not make two phases share one spec file
  const template = templateOf(plan.stack.name);
  const t = template === "generic" ? undefined : TEMPLATES[template];

  const readme = [
    `# ${name}`,
    "",
    plan.summary,
    "",
    `Stack: ${plan.stack.name}. ${plan.stack.reason}`,
    "",
    "## Run",
    "",
    ...fence(t ? t.run : [`# No build template exists for "${plan.stack.name}" yet: follow docs/plan/v${approved.version}.md`]),
    "",
    "## Test",
    "",
    ...fence(t ? t.test : ["# No test command is known for this stack yet"]),
    "",
    "## Plan and specs",
    "",
    `Built from plan ${record.id} (approved v${approved.version}). Every plan version is in \`docs/plan/\`, the phases in \`docs/specs/\`.`,
    "",
  ].join("\n");

  const files: ScaffoldFile[] = [
    ...(t ? t.files(name) : []),
    { path: "README.md", content: readme },
    { path: ".gitignore", content: `${[...(t?.ignore ?? []), ".factory/runs/", ".factory/phases.json*", "*.log"].join("\n")}\n` },
    ...record.versions.map((v) => ({ path: `docs/plan/v${v.version}.md`, content: renderPlanMarkdown(record, v.version) })),
    ...plan.phases.map((ph) => ({
      path: `docs/specs/phase-${slugId(ph.id)}.md`,
      content: [`# Phase ${ph.id}: ${ph.title}`, "", "## Goal", "", ph.goal, "", "## Tasks", "", ...(ph.tasks.length ? ph.tasks.map((x) => `- ${x}`) : ["- none"]), ""].join("\n"),
    })),
    { path: ".factory/app.json", content: json({ planId: record.id, planVersion: approved.version, platform: plan.platform, stack: plan.stack.name }) },
  ];
  return { template, files, configurable: template !== "generic" };
}
