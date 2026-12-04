import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GhMerger } from "../../src/adapters/ghMerger.ts";

/* A stub `gh` on a temp PATH records its argv; the real gh and the network are never touched. */
let dir: string;
const saved = { ...process.env };

async function installStub(mergeExit: number) {
  const script = join(dir, "gh-stub.mjs");
  await writeFile(
    script,
    [
      'import { appendFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      `appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(args) + "\\n");`,
      'if (args[0] === "pr" && args[1] === "view") process.stdout.write(JSON.stringify({ headRefOid: "abc123def" }));',
      `if (args[1] === "merge") { process.stderr.write("merge refused"); process.exit(${mergeExit}); }`,
    ].join("\n"),
    "utf8",
  );
  if (process.platform === "win32") {
    await writeFile(join(dir, "gh.cmd"), `@"${process.execPath}" "${script}" %*\r\n`, "utf8");
  } else {
    await writeFile(join(dir, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
    await chmod(join(dir, "gh"), 0o755);
  }
}
const calls = async () =>
  (await readFile(join(dir, "calls.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as string[]);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-ghstub-"));
  process.env.PATH = dir;
  process.env.Path = dir;
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) process.env[name] = dir;
});
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  await rm(dir, { recursive: true, force: true });
});

describe("GhMerger", () => {
  it("merges with --merge --match-head-commit at the reviewed commit, so a later push cannot slip in", async () => {
    await installStub(0);
    await new GhMerger().merge("https://github.com/acme/shop/pull/7", "abc123def");
    expect(await calls()).toEqual([["pr", "merge", "https://github.com/acme/shop/pull/7", "--merge", "--match-head-commit", "abc123def"]]);
  });

  it("closes a pull request with a comment and without deleting its branch", async () => {
    await installStub(0);
    await new GhMerger().close("https://github.com/acme/shop/pull/7", "Superseded by https://github.com/acme/shop/pull/9.");
    expect(await calls()).toEqual([["pr", "close", "https://github.com/acme/shop/pull/7", "--comment", "Superseded by https://github.com/acme/shop/pull/9."]]);
  });

  it("throws with gh's message when the merge is refused", async () => {
    await installStub(1);
    await expect(new GhMerger().merge("https://github.com/acme/shop/pull/7", "abc123def")).rejects.toThrow(/merge refused/);
  });
});
