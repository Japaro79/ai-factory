import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, providerOf, resolveDelivery } from "../src/config.ts";

let dir: string;
let example: Record<string, any>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-config-"));
  example = JSON.parse(await readFile("examples/project.json", "utf8"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function load(change: (raw: Record<string, any>) => void) {
  const raw = structuredClone(example);
  change(raw);
  const file = join(dir, "project.json");
  await writeFile(file, JSON.stringify(raw));
  return loadConfig(file);
}

describe("the AI provider per role", () => {
  it("defaults every role to claude", async () => {
    const config = await load(() => {});
    expect(providerOf(config.specWriter)).toBe("claude");
    expect(providerOf(config.builder)).toBe("claude");
    for (const lens of ["security", "ux", "ui", "code"] as const) expect(providerOf(config.reviewers[lens])).toBe("claude");
    expect(providerOf(config.memory.lessonWriter)).toBe("claude");
    expect(config.reviewers.security).toMatchObject({ model: "claude-sonnet-5-5", effort: "high", maxTurns: 20 });
  });

  it("accepts codex on the reviewers and the lesson writer, with the model optional", async () => {
    const config = await load((raw) => {
      raw.reviewers.security = { provider: "codex", allowUnconfinedReads: true };
      raw.reviewers.code = { provider: "codex", model: "gpt-5.5", allowUnconfinedReads: true };
      raw.memory = { lessonWriter: { provider: "codex", allowUnconfinedReads: true } };
    });
    expect(config.reviewers.security).toMatchObject({ provider: "codex", allowUnconfinedReads: true });
    expect(config.reviewers.security.model).toBeUndefined();
    expect(config.reviewers.code).toMatchObject({ provider: "codex", model: "gpt-5.5", allowUnconfinedReads: true });
    expect(providerOf(config.reviewers.ux)).toBe("claude");
    expect(config.memory.lessonWriter.provider).toBe("codex");
  });

  it("still requires a model for a claude role", async () => {
    await expect(load((raw) => delete raw.reviewers.ux.model)).rejects.toThrow();
  });

  it("accepts codex on the spec writer, with the opt-in", async () => {
    const config = await load((raw) => {
      raw.specWriter = { provider: "codex", allowUnconfinedReads: true };
    });
    expect(config.specWriter).toMatchObject({ provider: "codex", allowUnconfinedReads: true });
  });

  it("refuses codex on the builder with a message naming the fix", async () => {
    const error = await load((raw) => {
      raw.builder = { ...raw.builder, provider: "codex" };
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      'codex is supported for the spec writer, reviewers and the lesson writer only; set provider to "claude" for builder',
    );
  });

  it("refuses maxTurns and a missing opt-in on a codex spec writer, naming the role", async () => {
    const turns = await load((raw) => {
      raw.specWriter = { provider: "codex", maxTurns: 30, allowUnconfinedReads: true };
    }).catch((e: unknown) => e);
    expect((turns as Error).message).toBe("codex has no maxTurns setting; remove maxTurns from specWriter");
    const optIn = await load((raw) => {
      raw.specWriter = { provider: "codex" };
    }).catch((e: unknown) => e);
    expect((optIn as Error).message).toContain('set "allowUnconfinedReads": true on specWriter');
  });

  it("refuses maxTurns on a codex role, which has no turn limit, naming the role", async () => {
    const reviewer = await load((raw) => {
      raw.reviewers.ux = { provider: "codex", maxTurns: 20, allowUnconfinedReads: true };
    }).catch((e: unknown) => e);
    expect((reviewer as Error).message).toBe("codex has no maxTurns setting; remove maxTurns from reviewers.ux");
    const writer = await load((raw) => {
      raw.memory = { lessonWriter: { provider: "codex", maxTurns: 4, allowUnconfinedReads: true } };
    }).catch((e: unknown) => e);
    expect((writer as Error).message).toBe("codex has no maxTurns setting; remove maxTurns from memory.lessonWriter");
  });

  it("keeps effort on a codex role, and maxTurns on a claude one", async () => {
    const config = await load((raw) => {
      raw.reviewers.security = { provider: "codex", effort: "xhigh", allowUnconfinedReads: true };
    });
    expect(config.reviewers.security).toMatchObject({ provider: "codex", effort: "xhigh", allowUnconfinedReads: true });
    expect(config.reviewers.ux).toMatchObject({ maxTurns: 20 });
  });

  it("refuses a codex role without allowUnconfinedReads, naming the role, the reason and the setting", async () => {
    for (const [role, set] of [
      ["reviewers.security", (raw: any) => (raw.reviewers.security = { provider: "codex" })],
      ["reviewers.code", (raw: any) => (raw.reviewers.code = { provider: "codex", allowUnconfinedReads: false })],
      ["memory.lessonWriter", (raw: any) => (raw.memory = { lessonWriter: { provider: "codex" } })],
    ] as const) {
      const error = await load(set).catch((e: unknown) => e);
      expect((error as Error).message).toBe(
        `${role} runs on codex, which can read any file of your user (its sandbox limits only writes, not reads); set "allowUnconfinedReads": true on ${role} to accept that, or use provider "claude"`,
      );
    }
  });

  it("does not ask a disabled lesson writer to opt in", async () => {
    const config = await load((raw) => {
      raw.memory = { enabled: false, lessonWriter: { provider: "codex" } };
    });
    expect(config.memory.enabled).toBe(false);
  });

  it("refuses allowUnconfinedReads on a claude role instead of leaking it there", async () => {
    for (const [role, set] of [
      ["reviewers.ux", (raw: any) => (raw.reviewers.ux.allowUnconfinedReads = true)],
      ["builder", (raw: any) => (raw.builder.allowUnconfinedReads = true)],
    ] as const) {
      const error = await load(set).catch((e: unknown) => e);
      expect((error as Error).message).toBe(`allowUnconfinedReads is supported on codex roles only; remove it from ${role}`);
    }
  });
});

describe("delivery config", () => {
  it("loads a config without delivery exactly as before", async () => {
    const config = await load(() => {});
    expect("delivery" in config).toBe(false);
    expect(resolveDelivery(config)).toEqual({ platforms: [], readme: { path: "README.md" }, builds: {} });
  });

  it("fills the defaults of a delivery section", async () => {
    const config = await load((raw) => {
      raw.delivery = { smoke: { command: "node app.js" } };
    });
    expect(resolveDelivery(config)).toMatchObject({ platforms: [], smoke: { command: "node app.js", timeoutSeconds: 60 }, readme: { path: "README.md" } });
  });

  it("defaults flutter builds and lets an explicit build win", async () => {
    const config = await load((raw) => {
      raw.target.stack = "flutter";
      raw.delivery = { platforms: ["android", "windows"], builds: { android: { command: "custom", artifacts: ["a.apk"] } } };
    });
    const d = resolveDelivery(config);
    expect(d.builds.android).toEqual({ command: "custom", artifacts: ["a.apk"] });
    expect(d.builds.windows?.command).toBe("flutter build windows --release");
  });

  it("gives node projects no default builds and rejects an unknown platform", async () => {
    const config = await load((raw) => {
      raw.target.stack = "node";
      raw.delivery = { platforms: ["web"] };
    });
    expect(resolveDelivery(config).builds).toEqual({});
    await expect(load((raw) => (raw.delivery = { platforms: ["amiga"] }))).rejects.toThrow();
  });
});
