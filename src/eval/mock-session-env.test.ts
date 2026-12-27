import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runMockSession } from "./mock-session.js";
import { setActiveRunChildEnv } from "../run/child-env.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("mock session child env", () => {
  afterEach(() => {
    setActiveRunChildEnv(undefined);
  });

  it("does not inherit raw GIT_DIR for mock exec/bash children", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mock-env-")));
    git(root, "init");
    git(root, "config", "user.email", "mock@example.com");
    git(root, "config", "user.name", "Mock");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");

    const originalGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, "missing-git-dir");
    setActiveRunChildEnv({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
    });
    try {
      const result = await runMockSession({
        cwd: root,
        prompt: "status",
        timeoutMs: 10_000,
        actions: [{ type: "bash", command: "git rev-parse --is-inside-work-tree" }],
      });
      expect(result.actionOutcomes[0]?.blocked).toBe(false);
    } finally {
      if (originalGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = originalGitDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
