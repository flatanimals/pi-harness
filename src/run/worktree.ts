/**
 * Named-branch git worktrees for `pi-harness run`.
 *
 * Unlike eval worktrees, these check out `agent/<runId>` so commits remain
 * inspectable after the session. Clean exits remove the directory without
 * `--force`. Dirty exits leave the tree on disk.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { assertGitRepo } from "../eval/worktree.js";

export const CONTAINED_BRANCH_PREFIX = "agent/";
export const CONTAINED_WORKTREE_PREFIX = "pi-harness-run-";

export interface ContainedWorktreeHandle {
  path: string;
  baseRef: string;
  branch: string;
  runId: string;
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

function uniqueWorktreeDir(): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return mkdtempSync(join(tmpdir(), `${CONTAINED_WORKTREE_PREFIX}${stamp}-${rand}-`));
}

export function containedBranchName(runId: string): string {
  return `${CONTAINED_BRANCH_PREFIX}${runId}`;
}

export function createContainedWorktree(
  repoRoot: string,
  runId: string,
  baseRef: string = "HEAD"
): { ok: true; worktree: ContainedWorktreeHandle } | { ok: false; error: string } {
  const repoCheck = assertGitRepo(repoRoot);
  if (!repoCheck.ok) return repoCheck;

  const rev = git(repoRoot, ["rev-parse", "--verify", baseRef]);
  if (rev.status !== 0) {
    return { ok: false, error: `Invalid baseRef "${baseRef}": ${rev.stderr.trim() || rev.stdout.trim()}` };
  }

  const branch = containedBranchName(runId);
  const path = uniqueWorktreeDir();
  const add = git(repoRoot, ["worktree", "add", "-b", branch, path, baseRef]);
  if (add.status !== 0) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // ignore
    }
    git(repoRoot, ["worktree", "prune"]);
    return {
      ok: false,
      error: `Failed to create git worktree: ${add.stderr.trim() || add.stdout.trim()}`,
    };
  }

  return {
    ok: true,
    worktree: { path, baseRef, branch, runId },
  };
}

function ignoredPath(file: string, ignorePrefixes: string[]): boolean {
  const normalized = file.replace(/^\.\//, "");
  return ignorePrefixes.some((prefix) => {
    const p = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
    return normalized === p || normalized.startsWith(`${p}/`);
  });
}

function statusLines(worktreePath: string, short: boolean): string[] {
  const r = git(worktreePath, ["status", short ? "--short" : "--porcelain"]);
  return (r.stdout || "")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

function statusPath(line: string): string {
  const path = line.length > 3 ? line.slice(3) : line;
  const renameSep = " -> ";
  const renameAt = path.indexOf(renameSep);
  return renameAt === -1 ? path : path.slice(renameAt + renameSep.length);
}

/** Run-log / handoff artifacts are local and do not make a handoff incomplete. */
export const DEFAULT_DIRTY_IGNORE = [".pi/runs"];

export function worktreeIsDirty(worktreePath: string, ignorePrefixes: string[] = DEFAULT_DIRTY_IGNORE): boolean {
  return statusLines(worktreePath, false).some((line) => !ignoredPath(statusPath(line), ignorePrefixes));
}

export function worktreeStatusSummary(
  worktreePath: string,
  ignorePrefixes: string[] = DEFAULT_DIRTY_IGNORE
): string {
  return statusLines(worktreePath, true)
    .filter((line) => !ignoredPath(statusPath(line), ignorePrefixes))
    .join("\n");
}

/**
 * Remove a clean contained worktree directory. Does not use `--force`.
 * The `agent/<runId>` branch is kept in the parent repo.
 */
export function removeCleanContainedWorktree(
  repoRoot: string,
  worktreePath: string
): { ok: true } | { ok: false; error: string } {
  const remove = git(repoRoot, ["worktree", "remove", worktreePath]);
  if (remove.status !== 0) {
    return {
      ok: false,
      error: remove.stderr.trim() || remove.stdout.trim() || "git worktree remove failed",
    };
  }
  return { ok: true };
}

interface ListedWorktree {
  path: string;
  branch: string | null;
}

function listWorktrees(repoRoot: string): ListedWorktree[] {
  const r = git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (r.status !== 0) return [];
  const entries: ListedWorktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  const flush = () => {
    if (path) entries.push({ path, branch });
    path = null;
    branch = null;
  };
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length);
    } else if (line.startsWith("branch ")) {
      branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (line === "") {
      flush();
    }
  }
  flush();
  return entries;
}

function branchExists(repoRoot: string, branch: string): boolean {
  return git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}

/**
 * Remove leftover contained worktrees whose `agent/<runId>` branch still exists.
 * Branch refs are kept. Dirty leftovers are force-removed because prune is an
 * explicit cleanup command.
 */
export function pruneContainedWorktrees(repoRoot: string): {
  removed: string[];
  keptBranches: string[];
} {
  const removed: string[] = [];
  const keptBranches: string[] = [];
  const listed = listWorktrees(repoRoot);
  const primary = listed[0]?.path;

  for (const entry of listed) {
    if (!entry.branch || !entry.branch.startsWith(CONTAINED_BRANCH_PREFIX)) continue;
    if (primary && entry.path === primary) continue;
    if (!branchExists(repoRoot, entry.branch)) continue;

    const remove = git(repoRoot, ["worktree", "remove", "--force", entry.path]);
    if (remove.status !== 0 && existsSync(entry.path)) {
      try {
        rmSync(entry.path, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    git(repoRoot, ["worktree", "prune"]);
    removed.push(entry.path);
    keptBranches.push(entry.branch);
  }

  return { removed, keptBranches };
}

export function pushContainedBranch(
  repoRoot: string,
  branch: string
): { ok: true } | { ok: false; error: string } {
  const push = git(repoRoot, ["push", "-u", "origin", branch]);
  if (push.status !== 0) {
    return { ok: false, error: push.stderr.trim() || push.stdout.trim() || "git push failed" };
  }
  return { ok: true };
}
