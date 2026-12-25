import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { batchReader, inspectBlobs, isRealImage } from "../../src/checkpoint/imageContent.ts";

const bytes = (text: string) => Buffer.from(text, "latin1");
const PNG = bytes("\x89PNG\r\n\x1a\n\0");

describe("isRealImage", () => {
  it("accepts every supported signature followed by a NUL byte", () => {
    for (const head of ["\x89PNG\r\n\x1a\n", "\xff\xd8\xff", "GIF87a", "GIF89a", "RIFF\x01\x02\x03\x04WEBP"]) expect(isRealImage(bytes(`${head}\0data`))).toBe(true);
  });

  it("rejects text, a signature without NUL, a partial signature and a late NUL", () => {
    expect(isRealImage(bytes("plain\0text"))).toBe(false);
    expect(isRealImage(bytes("GIF89a=1;evil()"))).toBe(false);
    expect(isRealImage(bytes("\x89PNG\0\0"))).toBe(false);
    expect(isRealImage(bytes("RIFF\x01\x02\x03\x04WAVE\0"))).toBe(false);
    expect(isRealImage(bytes(`GIF89a${"a".repeat(8000)}\0`))).toBe(false);
    expect(isRealImage(Buffer.alloc(0))).toBe(false);
  });
});

describe("batchReader", () => {
  const one = "1".repeat(40);
  const two = "2".repeat(40);
  const three = "3".repeat(40);
  const body = Buffer.concat([PNG, Buffer.alloc(20000, 7)]);
  const output = Buffer.concat([
    bytes(`${one} blob ${body.length}\n`),
    body,
    bytes(`\n${two} missing\n${three} blob 3\nabc\n`),
  ]);
  const expected = [
    [one, { size: body.length, image: true }],
    [two, { size: 0, image: false }],
    [three, { size: 3, image: false }],
  ];

  it("reads the same result however the output is cut into chunks, a missing blob included", () => {
    for (const step of [1, 7, 41, 4096, output.length]) {
      const reader = batchReader();
      for (let i = 0; i < output.length; i += step) reader.push(output.subarray(i, i + step));
      expect([...reader.result()]).toEqual(expected);
    }
  });

  it("rejects output cut short", () => {
    const reader = batchReader();
    reader.push(output.subarray(0, 100));
    expect(() => reader.result()).toThrow(/cat-file/);
  });

  it("rejects an unexpected line", () => {
    expect(() => batchReader().push(bytes("nonsense\n"))).toThrow(/cat-file/);
  });
});

describe("inspectBlobs", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "factory-image-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads real blobs and reports a missing one as not an image", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await writeFile(join(dir, "x"), PNG);
    const id = execFileSync("git", ["hash-object", "-w", "x"], { cwd: dir, encoding: "utf8" }).trim();
    const missing = "0".repeat(39) + "1";
    const blobs = await inspectBlobs(dir, [id, missing]);
    expect(blobs.get(id)).toEqual({ size: PNG.length, image: true });
    expect(blobs.get(missing)).toEqual({ size: 0, image: false });
  });

  it("rejects when git fails", async () => {
    // A .git file that points nowhere: git exits non-zero even if a parent folder is a repository.
    await writeFile(join(dir, ".git"), "gitdir: nowhere\n");
    await expect(inspectBlobs(dir, Array<string>(5000).fill("1".repeat(40)))).rejects.toThrow();
  });

  it("rejects when git cannot be spawned", async () => {
    await expect(inspectBlobs(join(dir, "absent"), ["1".repeat(40)])).rejects.toThrow();
  });
});
