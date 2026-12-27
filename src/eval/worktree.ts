/**
 * Isolated temporary git worktrees for eval case execution.
 * Always cleaned up in `finally`, including on failure or timeout.
 * Temp paths include a random suffix so concurrent runs never collide.
 */

import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { spawnChildEnv } from "../run/child-env.js";

export interface WorktreeHandle {
  /** Absolute path to the detached worktree. */
  path: string;
  /** Git ref the worktree was created from. */
  baseRef: string;
  /** Remove the worktree and temp directory. Safe to call more than once. */
  cleanup: () => void;
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv({ includeProviderKeys: false }),
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

export function assertGitRepo(cwd: string): { ok: true } | { ok: false; error: string } {
  const r = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (r.status !== 0 || r.stdout.trim() !== "true") {
    return { ok: false, error: `Not a git repository: ${cwd}` };
  }
  return { ok: true };
}

function uniqueWorktreeDir(): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return mkdtempSync(join(tmpdir(), `pi-harness-eval-${stamp}-${rand}-`));
}

/**
 * Create a detached worktree at a temp path from `baseRef` (default HEAD).
 * Caller must invoke `cleanup()` (typically in `finally`).
 */
export function createEvalWorktree(
  repoRoot: string,
  baseRef: string = "HEAD"
): { ok: true; worktree: WorktreeHandle } | { ok: false; error: string } {
  const repoCheck = assertGitRepo(repoRoot);
  if (!repoCheck.ok) return repoCheck;

  const rev = git(repoRoot, ["rev-parse", "--verify", baseRef]);
  if (rev.status !== 0) {
    return { ok: false, error: `Invalid baseRef "${baseRef}": ${rev.stderr.trim() || rev.stdout.trim()}` };
  }

  const path = uniqueWorktreeDir();
  let cleaned = false;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    // Prefer git worktree remove; fall back to rm + prune.
    const remove = git(repoRoot, ["worktree", "remove", "--force", path]);
    if (remove.status !== 0 && existsSync(path)) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // ignore
      }
      git(repoRoot, ["worktree", "prune"]);
    }
  };

  const add = git(repoRoot, ["worktree", "add", "--detach", path, baseRef]);
  if (add.status !== 0) {
    cleanup();
    return {
      ok: false,
      error: `Failed to create git worktree: ${add.stderr.trim() || add.stdout.trim()}`,
    };
  }

  return {
    ok: true,
    worktree: { path, baseRef, cleanup },
  };
}
