/**
 * Collect diffs for secret scanning: staged (commit) and unpushed (push).
 */

import { spawnSync } from "node:child_process";

function git(args: string[], cwd: string): { stdout: string; status: number } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: 30_000,
  });
  return {
    stdout: result.stdout ?? "",
    status: result.status ?? 1,
  };
}

/** Staged changes that a `git commit` would include. */
export function getStagedDiff(cwd: string): string {
  const { stdout } = git(["diff", "--cached", "--no-ext-diff", "--full-index"], cwd);
  return stdout;
}

/**
 * Diff of commits not on the upstream tracking branch.
 * Falls back to unpushed commits vs remotes, then to staged+unstaged if no remotes.
 */
export function getUnpushedDiff(cwd: string): string {
  // Prefer @{upstream}
  const up = git(["rev-parse", "--abbrev-ref", "@{upstream}"], cwd);
  if (up.status === 0 && up.stdout.trim()) {
    const range = git(["diff", "--no-ext-diff", "--full-index", "@{upstream}...HEAD"], cwd);
    if (range.status === 0) return range.stdout;
  }

  // Fallback: commits not reachable from any remote-tracking branch
  const unpushed = git(["rev-list", "--max-count=50", "HEAD", "--not", "--remotes"], cwd);
  if (unpushed.status === 0 && unpushed.stdout.trim()) {
    const shas = unpushed.stdout.trim().split("\n").filter(Boolean);
    if (shas.length > 0) {
      const oldest = shas[shas.length - 1]!;
      const range = git(["diff", "--no-ext-diff", "--full-index", `${oldest}^..HEAD`], cwd);
      if (range.status === 0) return range.stdout;
      // root commit case
      const show = git(["show", "--no-ext-diff", "--full-index", "--format=", ...shas], cwd);
      return show.stdout;
    }
  }

  // No remotes / nothing unpushed: still scan staged + working tree as a safety net
  const staged = getStagedDiff(cwd);
  const work = git(["diff", "--no-ext-diff", "--full-index", "HEAD"], cwd);
  return [staged, work.stdout].filter(Boolean).join("\n");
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
