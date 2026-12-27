import { spawnSync } from "node:child_process";
import { redactSecrets } from "../../secret-scan/redact.js";
import { spawnChildEnv } from "../../run/child-env.js";
import type { GitDiffGrader, GraderResult } from "../types.js";

export interface GitDiffGraderContext {
  cwd: string;
}

/**
 * Combine `git diff` with porcelain status so new untracked files are visible
 * to contains/regex assertions (agents often create files rather than edit).
 */
function collectDiffText(cwd: string, grader: GitDiffGrader): { ok: true; text: string } | { ok: false; error: string } {
  const args = ["diff"];
  if (grader.staged) args.push("--cached");
  if (grader.path) args.push("--", grader.path);

  const diff = spawnSync("git", args, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  if (diff.error) {
    return { ok: false, error: `git diff failed: ${diff.error.message}` };
  }

  const statusArgs = ["status", "--porcelain", "-u"];
  if (grader.path) statusArgs.push("--", grader.path);
  const status = spawnSync("git", statusArgs, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  if (status.error) {
    return { ok: false, error: `git status failed: ${status.error.message}` };
  }

  const text = `${status.stdout ?? ""}\n${diff.stdout ?? ""}`;
  return { ok: true, text };
}

export function gradeGitDiff(grader: GitDiffGrader, ctx: GitDiffGraderContext): GraderResult {
  const collected = collectDiffText(ctx.cwd, grader);
  if (!collected.ok) {
    return {
      graderType: "gitDiff",
      passed: false,
      reason: redactSecrets(collected.error),
    };
  }

  const diff = collected.text;

  if (grader.contains !== undefined && !diff.includes(grader.contains)) {
    return {
      graderType: "gitDiff",
      passed: false,
      reason: redactSecrets(`git diff missing ${JSON.stringify(grader.contains)}`),
    };
  }

  if (grader.notContains !== undefined && diff.includes(grader.notContains)) {
    return {
      graderType: "gitDiff",
      passed: false,
      reason: redactSecrets(`git diff must not contain ${JSON.stringify(grader.notContains)}`),
    };
  }

  if (grader.regex !== undefined) {
    const re = new RegExp(grader.regex);
    if (!re.test(diff)) {
      return {
        graderType: "gitDiff",
        passed: false,
        reason: redactSecrets(`git diff did not match /${grader.regex}/`),
      };
    }
  }

  // If no positive assertions were given, require a non-empty diff/status.
  if (
    grader.contains === undefined &&
    grader.notContains === undefined &&
    grader.regex === undefined
  ) {
    if (diff.trim().length === 0) {
      return {
        graderType: "gitDiff",
        passed: false,
        reason: "git diff was empty (expected changes)",
      };
    }
  }

  return {
    graderType: "gitDiff",
    passed: true,
    reason: "git diff ok",
  };
}
