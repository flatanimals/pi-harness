/**
 * Named-branch git worktrees for `pi-harness run`.
 *
 * Unlike eval worktrees, these check out `agent/<runId>` so commits remain
 * inspectable after the session. Clean exits remove the directory without
 * `--force`. Dirty exits leave the tree on disk.
 */

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { assertGitRepo } from "../eval/worktree.js";
import { spawnChildEnv, spawnPushEnv } from "./child-env.js";

export const CONTAINED_BRANCH_PREFIX = "agent/";
export const CONTAINED_WORKTREE_PREFIX = "pi-harness-run-";
export const VERIFICATION_WORKTREE_PREFIX = "pi-harness-verify-";

export interface ContainedWorktreeHandle {
  path: string;
  baseRef: string;
  branch: string;
  runId: string;
}

function git(
  cwd: string,
  args: string[],
  options?: { includeProviderKeys?: boolean }
): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv({ includeProviderKeys: options?.includeProviderKeys ?? false }),
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

function verificationGit(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  return git(cwd, args, { includeProviderKeys: false });
}

function uniqueWorktreeDir(prefix = CONTAINED_WORKTREE_PREFIX): string {
  const stamp = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return mkdtempSync(join(tmpdir(), `${prefix}${stamp}-${rand}-`));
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

  let canonical = path;
  try {
    canonical = realpathSync(path);
  } catch {
    // keep the created path if the directory cannot be resolved
  }

  return {
    ok: true,
    worktree: { path: canonical, baseRef, branch, runId },
  };
}

export interface VerificationWorktreeHandle {
  path: string;
  commit: string;
  cleanup: () => void;
}

/**
 * Ephemeral detached worktree for post-run reference tests. Always call
 * `cleanup()` in `finally`. The agent branch is never checked out here.
 */
export function createDetachedVerificationWorktree(
  repoRoot: string,
  commit: string
): { ok: true; worktree: VerificationWorktreeHandle } | { ok: false; error: string } {
  const repoCheck = assertGitRepo(repoRoot);
  if (!repoCheck.ok) return repoCheck;

  const rev = verificationGit(repoRoot, ["rev-parse", "--verify", `${commit}^{commit}`]);
  if (rev.status !== 0) {
    return { ok: false, error: `Invalid verification commit "${commit}": ${rev.stderr.trim() || rev.stdout.trim()}` };
  }
  const resolved = rev.stdout.trim();
  const path = uniqueWorktreeDir(VERIFICATION_WORKTREE_PREFIX);
  let cleaned = false;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    unlinkWorktreeNodeModulesSymlink(path);
    const remove = verificationGit(repoRoot, ["worktree", "remove", "--force", path]);
    if (remove.status !== 0 && existsSync(path)) {
      unlinkWorktreeNodeModulesSymlink(path);
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // ignore
      }
      verificationGit(repoRoot, ["worktree", "prune"]);
    }
  };

  const add = verificationGit(repoRoot, ["worktree", "add", "--detach", path, resolved]);
  if (add.status !== 0) {
    cleanup();
    return {
      ok: false,
      error: `Failed to create verification worktree: ${add.stderr.trim() || add.stdout.trim()}`,
    };
  }

  let canonical = path;
  try {
    canonical = realpathSync(path);
  } catch {
    // keep the created path if the directory cannot be resolved
  }

  return {
    ok: true,
    worktree: { path: canonical, commit: resolved, cleanup },
  };
}

/**
 * Linked worktrees check out tracked files only. When the primary checkout has
 * an installed `node_modules` tree and git ignores that path, point the
 * worktree at the primary tree so contained verification commands can run
 * without `npm ci` (mutating installs stay blocked in contained mode).
 *
 * The symlink is skipped unless `git check-ignore` confirms `node_modules` is
 * ignored, so a repository that tracks `node_modules` is never dirtied.
 */
export function bootstrapWorktreeNodeModules(repoRoot: string, worktreePath: string): boolean {
  const primary = join(repoRoot, "node_modules");
  const linked = join(worktreePath, "node_modules");
  if (!existsSync(primary)) return false;
  try {
    if (!statSync(primary).isDirectory()) return false;
  } catch {
    return false;
  }
  if (existsSync(linked)) return false;

  const ignored = git(repoRoot, ["check-ignore", "-q", "node_modules"], { includeProviderKeys: false });
  if (ignored.status !== 0) return false;

  let target = primary;
  try {
    target = realpathSync(primary);
  } catch {
    // keep the unresolved primary path
  }
  const type = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(target, linked, type);
  // `node_modules/` ignores a real directory, but git treats the worktree
  // symlink as a file. The common exclude file keeps `git status` clean
  // without changing the project's tracked ignore rules.
  excludeNodeModulesSymlink(worktreePath);
  return true;
}

function excludeNodeModulesSymlink(worktreePath: string): void {
  const common = git(worktreePath, ["rev-parse", "--git-common-dir"], { includeProviderKeys: false });
  if (common.status !== 0 || !common.stdout.trim()) return;
  const resolved = common.stdout.trim();
  const dir = resolved.startsWith("/") ? resolved : join(worktreePath, resolved);
  const infoDir = join(dir, "info");
  const excludePath = join(infoDir, "exclude");
  mkdirSync(infoDir, { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf-8") : "";
  if (existing.split(/\r?\n/).some((line) => line.trim() === "node_modules")) return;
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(excludePath, `${prefix}node_modules\n`);
}

/**
 * Drop a worktree `node_modules` symlink without following it. Recursive
 * removal must never walk into the primary checkout's real install tree.
 */
export function unlinkWorktreeNodeModulesSymlink(worktreePath: string): void {
  const linked = join(worktreePath, "node_modules");
  try {
    if (lstatSync(linked).isSymbolicLink()) unlinkSync(linked);
  } catch {
    // missing or already gone
  }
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
  worktreePath: string,
  ignorePrefixes: string[] = DEFAULT_DIRTY_IGNORE
): { ok: true } | { ok: false; error: string } {
  unlinkWorktreeNodeModulesSymlink(worktreePath);
  // Run-log artifacts are ignored for dirty checks but still block `git worktree remove`.
  // Remove only untracked/ignored runtime files so a committed path under
  // runLog.dir stays in the tree and can fail --allow-path closed.
  if (!worktreeIsDirty(worktreePath, ignorePrefixes)) {
    for (const prefix of ignorePrefixes) {
      git(worktreePath, ["clean", "-fdx", "--", prefix]);
    }
  }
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

    unlinkWorktreeNodeModulesSymlink(entry.path);
    const remove = git(repoRoot, ["worktree", "remove", "--force", entry.path]);
    if (remove.status !== 0 && existsSync(entry.path)) {
      unlinkWorktreeNodeModulesSymlink(entry.path);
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
  const push = spawnSync("git", ["push", "-u", "origin", branch], {
    cwd: repoRoot,
    encoding: "utf-8",
    env: spawnPushEnv(),
  });
  const pushResult = {
    status: push.status ?? 1,
    stdout: push.stdout ?? "",
    stderr: push.stderr ?? "",
  };
  if (pushResult.status !== 0) {
    return { ok: false, error: pushResult.stderr.trim() || pushResult.stdout.trim() || "git push failed" };
  }
  return { ok: true };
}
