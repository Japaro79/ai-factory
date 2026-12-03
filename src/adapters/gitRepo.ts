import type { GitRepo } from "../application/ports.ts";
import { execOk, exec } from "./shell.ts";

/** Git through the `git` CLI. */
export class GitCli implements GitRepo {
  async init(dir: string, branch: string): Promise<void> {
    await execOk("git", ["init", "-b", branch], { cwd: dir });
  }

  async commitAll(dir: string, message: string): Promise<void> {
    await execOk("git", ["add", "-A"], { cwd: dir });
    // A fresh machine may have no git identity; the factory's own noreply one is used only then.
    const email = await exec("git", ["config", "user.email"], { cwd: dir });
    const identity = email.stdout.trim() ? [] : ["-c", "user.name=AI Factory", "-c", "user.email=factory@users.noreply.github.com"];
    await execOk("git", [...identity, "commit", "-m", message], { cwd: dir });
  }
}
