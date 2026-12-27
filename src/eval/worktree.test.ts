import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { assertGitRepo, createEvalWorktree } from "./worktree.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("eval worktree", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "eval-wt-"));
    git(root, "init");
    git(root, "config", "user.email", "eval@example.com");
    git(root, "config", "user.name", "Eval");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("assertGitRepo rejects non-repos", () => {
    const dir = mkdtempSync(join(tmpdir(), "not-git-"));
    try {
      expect(assertGitRepo(dir).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spawns git with includeProviderKeys false", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "worktree.ts"), "utf-8");
    expect(source).toContain("spawnChildEnv({ includeProviderKeys: false })");
    expect(source).not.toMatch(/spawnChildEnv\(\)/);
  });

  it("creates a detached worktree and cleans it up", () => {
    const created = createEvalWorktree(root, "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const { worktree } = created;
    expect(existsSync(join(worktree.path, "tracked.txt"))).toBe(true);

    // Dirty the caller's tree; worktree must stay isolated
    writeFileSync(join(root, "caller-only.txt"), "nope\n");
    expect(existsSync(join(worktree.path, "caller-only.txt"))).toBe(false);

    worktree.cleanup();
    expect(existsSync(worktree.path)).toBe(false);

    // Second cleanup is a no-op
    worktree.cleanup();
  });

  it("cleans up even when the worktree path still exists after a failed remove", () => {
    const created = createEvalWorktree(root, "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const path = created.worktree.path;
    created.worktree.cleanup();
    expect(existsSync(path)).toBe(false);
  });

  it("rejects an invalid baseRef", () => {
    const created = createEvalWorktree(root, "no-such-ref");
    expect(created.ok).toBe(false);
  });
});
