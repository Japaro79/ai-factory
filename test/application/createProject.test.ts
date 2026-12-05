import { describe, expect, it } from "vitest";
import { OfflinePlanner } from "../../src/adapters/offlinePlanner.ts";
import { createProject, type CreateDeps } from "../../src/application/createProject.ts";
import type { PlanStore } from "../../src/application/ports.ts";
import { addVersion, approve, type Plan, type PlanRecord } from "../../src/domain/plan.ts";

const delivery = {
  platforms: ["windows" as const],
  smoke: { command: "npm start", timeoutSeconds: 30, expectOutput: "ready" },
  readme: { path: "README.md" },
  builds: { windows: { command: "npm run dist", artifacts: ["dist/app.exe"] } },
};

async function record(status: "draft" | "approved", over: Partial<Plan> = {}): Promise<PlanRecord> {
  const plan = { ...(await new OfflinePlanner().propose({ idea: "a shop", platform: "pc" })).output, ...over };
  const draft = addVersion({ id: "plan-1", idea: "a shop", platform: "pc", status: "draft", versions: [] }, plan, "a shop", new Date("2026-12-01T10:00:00Z"));
  return status === "approved" ? approve(draft) : draft;
}

function fakes(rec: PlanRecord | undefined, existing?: { empty: boolean }, registered?: string) {
  const calls: string[] = [];
  const written: string[] = [];
  const renders: unknown[][] = [];
  const deps: CreateDeps = {
    plans: { load: async () => rec, save: async () => {}, list: async () => [] } satisfies PlanStore,
    files: {
      exists: async () => existing !== undefined,
      isEmptyDir: async () => existing?.empty ?? false,
      write: async (_dir, path) => void written.push(path),
    },
    git: { init: async (_d, branch) => void calls.push(`init ${branch}`), commitAll: async (_d, m) => void calls.push(`commit ${m}`) },
    host: { createPrivate: async (i) => (calls.push(`host ${JSON.stringify(i)}`), { url: `https://github.com/${i.owner}/${i.name}` }) },
    catalog: {
      add: async (i) => void calls.push(`catalog ${i.name}`),
      find: async (name) => (name === registered ? { repoPath: "elsewhere/acme-shop" } : undefined),
    },
    config: { render: (...args) => (renders.push(args), "{}\n") },
  };
  return { deps, calls, written, renders };
}
const input = { planId: "plan-1", name: "acme-shop", parentDir: "parent", owner: "acme", dryRun: false };

describe("createProject", () => {
  it("refuses everything it must, with a clear message and nothing written or called", async () => {
    const cases: [string, Parameters<typeof fakes>, Partial<typeof input>, string][] = [
      ["draft plan", [await record("draft")], {}, "is not approved yet"],
      ["unknown plan", [undefined], {}, 'Unknown plan "plan-1"'],
      ["non-empty folder", [await record("approved"), { empty: false }], {}, "already exists and is not empty"],
      ["invalid name", [await record("approved")], { name: "Acme Shop" }, 'Invalid project name "Acme Shop"'],
      ["reserved Windows name", [await record("approved")], { name: "con" }, 'Invalid project name "con"'],
      ["registered name", [await record("approved"), undefined, "acme-shop"], {}, 'project name "acme-shop" is already used by elsewhere/acme-shop'],
      ["missing owner", [await record("approved")], { owner: undefined }, "--owner <github owner> is required"],
      ["invalid owner", [await record("approved")], { owner: "a&b" }, 'Invalid GitHub owner "a&b"'],
      [
        "delivery artifact outside the repository",
        [await record("approved", { delivery: { ...delivery, builds: { windows: { command: "npm run dist", artifacts: ["../app.exe"] } } } })],
        {},
        'the delivery artifact "../app.exe" for "windows" must be a path inside the repository',
      ],
    ];
    for (const [label, args, over, message] of cases) {
      const f = fakes(...args);
      await expect(createProject({ ...input, ...over }, f.deps), label).rejects.toThrow(message);
      expect([f.written, f.calls], label).toEqual([[], []]);
    }
  });

  it("accepts an existing empty folder, scaffolds, commits once, registers and creates the private repo", async () => {
    const f = fakes(await record("approved"), { empty: true });
    const r = await createProject(input, f.deps);
    expect(r.repoUrl).toBe("https://github.com/acme/acme-shop");
    expect(r.files).toContain(".factory/project.json");
    expect(f.calls.map((c) => c.split(" ")[0])).toEqual(["init", "commit", "catalog", "host"]);
    expect(f.calls[0]).toBe("init main");
    expect(f.calls[1]).toBe("commit chore: scaffold acme-shop from approved plan v1");
    expect(f.calls[3]).toContain('"name":"acme-shop"');
  });

  it("hands the approved version's delivery to the config writer, and nothing when the plan has none", async () => {
    const plain = fakes(await record("approved"));
    await createProject(input, plain.deps);
    expect(plain.renders).toEqual([[expect.stringContaining("acme-shop"), "acme/acme-shop", undefined]]);

    const withDelivery = fakes(await record("approved", { delivery }));
    await createProject(input, withDelivery.deps);
    expect(withDelivery.renders).toEqual([[expect.stringContaining("acme-shop"), "acme/acme-shop", delivery]]);
  });

  it("writes the delivery of the approved version, not of a newer one", async () => {
    const a = await record("draft", { delivery });
    const latest = { ...delivery, smoke: { command: "echo LATEST", timeoutSeconds: 30 } };
    const two = addVersion(a, { ...a.versions[0]!.plan, delivery: latest }, "more", new Date("2026-12-02T10:00:00Z"));
    const f = fakes(approve(two, 1));
    await createProject(input, f.deps);
    expect(f.renders).toEqual([[expect.stringContaining("acme-shop"), "acme/acme-shop", delivery]]);
  });

  it("refuses a hand-edited approved plan whose artifact leaves the repository, writing nothing", async () => {
    const bad = { ...delivery, builds: { windows: { command: "npm run dist", artifacts: ["../../outside"] } } };
    const f = fakes(await record("approved", { delivery: bad }));
    await expect(createProject(input, f.deps)).rejects.toThrow(
      'Invalid plan: the delivery artifact "../../outside" for "windows" must be a path inside the repository.',
    );
    expect([f.written, f.calls, f.renders]).toEqual([[], [], []]);
  });

  it("never calls the host on a dry run", async () => {
    const f = fakes(await record("approved"));
    const r = await createProject({ ...input, dryRun: true }, f.deps);
    expect([r.repoUrl, f.calls.some((c) => c.startsWith("host"))]).toEqual([undefined, false]);
    expect(f.calls.some((c) => c.startsWith("catalog"))).toBe(true);
  });

  it("explains that the local project exists when the repository cannot be created", async () => {
    const f = fakes(await record("approved"));
    f.deps.host = {
      createPrivate: async () => {
        throw new Error("gh failed");
      },
    };
    await expect(createProject(input, f.deps)).rejects.toThrow("was created in");
    expect(f.calls.some((c) => c.startsWith("commit"))).toBe(true);
  });
});
