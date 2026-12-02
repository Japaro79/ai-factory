import { describe, expect, it } from "vitest";
import config from "../../vitest.config.ts";

describe("vitest config", () => {
  it("skips the full checkouts that agent worktrees leave under .claude/worktrees, keeping vitest's default excludes", () => {
    const exclude = config.test?.exclude ?? [];
    expect(exclude).toContain(".claude/worktrees/**");
    expect(exclude).toContain("**/node_modules/**");
  });
});
