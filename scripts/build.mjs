// Compiles src/ to dist/ for the npm package: tsc (tsconfig.build.json), then the two things tsc does not do.
// Node only, so `npm run build` and the `prepack` hook work the same on Windows, macOS and Linux.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");

rmSync(join(root, "dist"), { recursive: true, force: true });
const result = spawnSync(process.execPath, [tsc, "-p", join(root, "tsconfig.build.json")], { cwd: root, stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);

// The dashboard serves this page from next to its compiled module.
copyFileSync(join(root, "src", "dashboard", "page.html"), join(root, "dist", "dashboard", "page.html"));

// src/cli.ts starts with a tsx shebang for development; the package runs on plain node.
const cli = join(root, "dist", "cli.js");
const code = readFileSync(cli, "utf8").replace(/^#![^\r\n]*/, "#!/usr/bin/env node");
writeFileSync(cli, code);
chmodSync(cli, 0o755);
