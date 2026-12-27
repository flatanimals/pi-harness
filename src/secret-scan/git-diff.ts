/**
 * Collect diffs for secret scanning: staged (commit) and unpushed (push).
 */

import { spawnSync } from "node:child_process";
import { spawnGitTargetEnv } from "../run/child-env.js";

/** Repository a commit/push scan should inspect. */
export interface GitDiffTarget {
  cwd: string;
  gitDir?: string;
  workTree?: string;
}

function asTarget(cwdOrTarget: string | GitDiffTarget): GitDiffTarget {
  return typeof cwdOrTarget === "string" ? { cwd: cwdOrTarget } : cwdOrTarget;
}

function git(args: string[], cwdOrTarget: string | GitDiffTarget): { stdout: string; status: number; stderr: string } {
  const target = asTarget(cwdOrTarget);
  const env = spawnGitTargetEnv({
    ...(target.gitDir ? { gitDir: target.gitDir } : {}),
    ...(target.workTree ? { workTree: target.workTree } : {}),
  });
  const result = spawnSync("git", args, {
    cwd: target.cwd,
    env,
    encoding: "utf-8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: 30_000,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status ?? 1,
  };
}

/** Staged changes that a `git commit` would include. */
export function getStagedDiff(cwdOrTarget: string | GitDiffTarget): string {
  const { stdout } = git(["diff", "--cached", "--no-ext-diff", "--full-index"], cwdOrTarget);
  return stdout;
}

/**
 * Diff of commits not on the upstream tracking branch.
 *
 * Fallback order (fail closed if none work):
 * 1. @{upstream}...HEAD
 * 2. merge-base against remote default branch (origin/HEAD) … HEAD
 * 3. commits reachable from HEAD not on any remote-tracking ref
 */
export function getUnpushedDiff(cwdOrTarget: string | GitDiffTarget): string {
  const cwd = cwdOrTarget;
  // Prefer @{upstream}
  const up = git(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd);
  if (up.status === 0 && up.stdout.trim()) {
    const range = git(["diff", "--no-ext-diff", "--full-index", "@{upstream}...HEAD"], cwd);
    if (range.status === 0) return range.stdout;
  }

  // Fallback: merge-base against remote default branch (origin/HEAD)
  const originHead = git(["rev-parse", "--verify", "origin/HEAD"], cwd);
  if (originHead.status === 0 && originHead.stdout.trim()) {
    const mergeBase = git(["merge-base", "origin/HEAD", "HEAD"], cwd);
    if (mergeBase.status === 0 && mergeBase.stdout.trim()) {
      const base = mergeBase.stdout.trim();
      const range = git(["diff", "--no-ext-diff", "--full-index", `${base}...HEAD`], cwd);
      if (range.status === 0) return range.stdout;
    }
  }

  // Fallback: commits not reachable from any remote-tracking branch
  const unpushed = git(["rev-list", "--max-count=200", "HEAD", "--not", "--remotes"], cwd);
  if (unpushed.status === 0) {
    const shas = unpushed.stdout.trim().split("\n").filter(Boolean);
    if (shas.length === 0) {
      // Nothing unpushed — empty diff is fine
      return "";
    }
    const oldest = shas[shas.length - 1]!;
    const range = git(["diff", "--no-ext-diff", "--full-index", `${oldest}^..HEAD`], cwd);
    if (range.status === 0) return range.stdout;
    // root commit case
    const show = git(["show", "--no-ext-diff", "--full-index", "--format=", ...shas], cwd);
    if (show.status === 0) return show.stdout;
  }

  throw new Error(
    "secret-scan: cannot determine unpushed commits (no upstream, no origin/HEAD merge-base, and remote-ref scan failed). Refusing to push."
  );
}

/** Format findings for a block reason — never includes secret values. */
export function formatFindingsBlock(findings: Array<{ file: string; line: number; ruleId: string }>, context: string): string {
  const lines = findings.map((f) => `  - ${f.file}:${f.line} [${f.ruleId}]`);
  return (
    `secret-scan blocked ${context}: ${findings.length} finding(s).\n` +
    lines.join("\n") +
    `\nMove secrets to env/credentials, rotate if leaked, and never use --no-verify.`
  );
}
