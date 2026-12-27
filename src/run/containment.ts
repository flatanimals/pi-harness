/**
 * Verify contained-run activation from git, not from environment metadata.
 *
 * `PI_HARNESS_CONTAINED` and `PI_HARNESS_BRANCH` may be logged, but forging
 * them on the primary checkout must not unlock autonomous writes.
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { getBudgetSnapshot } from "../extensions/budget-gate.js";
import { getTaskIdentity } from "../extensions/lifecycle.js";
import {
  analyzeGitOps,
  collectGitInvocations,
  gitInvocationHasTargetOverride,
  isGitWriteSubcommand,
  resolveGitInvocationRepo,
} from "../secret-scan/git-ops.js";
import { analyzeBashCommand } from "../utils/bash-analyzer.js";
import { canonicalPath, isPathInsideRoot } from "../utils/path-matcher.js";
import { splitCommands } from "../utils/shell.js";
import { CONTAINED_BRANCH_PREFIX } from "./worktree.js";
import { spawnChildEnv } from "./child-env.js";
import type { SessionBudget } from "./budget.js";

export const CONTAINMENT_REQUIREMENTS = [
  "linked-worktree",
  "branch",
  "budget.maxCostUsd",
  "budget.maxTurns",
  "budget.maxWallClockMs",
  "hasUI",
] as const;

export type ContainmentRequirement = (typeof CONTAINMENT_REQUIREMENTS)[number];

export interface ContainmentEnvMetadata {
  contained?: string;
  branch?: string;
  runId?: string;
}

export interface ContainmentActivation {
  active: boolean;
  missing: ContainmentRequirement[];
  linkedWorktree: boolean;
  branch: string | null;
  runId: string | null;
  budget: SessionBudget;
  env: ContainmentEnvMetadata;
}

export interface ContainedBashDecision {
  allow: boolean;
  reason?: string;
}

function git(cwd: string, args: string[]): { status: number; stdout: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  return { status: r.status ?? 1, stdout: (r.stdout ?? "").trim() };
}

function resolveGitPath(cwd: string, raw: string): string {
  const absolute = isAbsolute(raw) ? raw : resolve(cwd, raw);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** True when `cwd` is a linked git worktree, not the primary checkout. */
export function isLinkedGitWorktree(cwd: string): boolean {
  const gitDir = git(cwd, ["rev-parse", "--git-dir"]);
  const commonDir = git(cwd, ["rev-parse", "--git-common-dir"]);
  if (gitDir.status !== 0 || commonDir.status !== 0) return false;
  if (!gitDir.stdout || !commonDir.stdout) return false;
  return resolveGitPath(cwd, gitDir.stdout) !== resolveGitPath(cwd, commonDir.stdout);
}

/** Current branch from git. Detached HEAD returns null. */
export function currentGitBranch(cwd: string): string | null {
  const r = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (r.status !== 0) return null;
  return r.stdout && r.stdout !== "HEAD" ? r.stdout : null;
}

export function containedRunIdFromBranch(branch: string | null): string | null {
  if (!branch || !branch.startsWith(CONTAINED_BRANCH_PREFIX)) return null;
  const runId = branch.slice(CONTAINED_BRANCH_PREFIX.length);
  return runId.length > 0 ? runId : null;
}

function expectedRunId(): string | null {
  const identity = getTaskIdentity()?.runId;
  if (identity && identity.length > 0) return identity;
  const envRunId = process.env.PI_HARNESS_RUN_ID;
  return typeof envRunId === "string" && envRunId.length > 0 ? envRunId : null;
}

function envMetadata(): ContainmentEnvMetadata {
  const env: ContainmentEnvMetadata = {};
  if (process.env.PI_HARNESS_CONTAINED !== undefined) env.contained = process.env.PI_HARNESS_CONTAINED;
  if (process.env.PI_HARNESS_BRANCH !== undefined) env.branch = process.env.PI_HARNESS_BRANCH;
  if (process.env.PI_HARNESS_RUN_ID !== undefined) env.runId = process.env.PI_HARNESS_RUN_ID;
  return env;
}

/**
 * All activation requirements must hold. Environment stamps are recorded as
 * metadata only and never satisfy a requirement on their own.
 */
export function evaluateContainmentActivation(options: {
  cwd: string;
  hasUI: boolean;
}): ContainmentActivation {
  const missing: ContainmentRequirement[] = [];
  const linkedWorktree = isLinkedGitWorktree(options.cwd);
  if (!linkedWorktree) missing.push("linked-worktree");

  const branch = currentGitBranch(options.cwd);
  const branchRunId = containedRunIdFromBranch(branch);
  const runId = expectedRunId() ?? branchRunId;
  const branchOk =
    branchRunId !== null && (runId === null || branch === `${CONTAINED_BRANCH_PREFIX}${runId}`);
  if (!branchOk) missing.push("branch");

  const budget = { ...getBudgetSnapshot().resolved };
  if (budget.maxCostUsd === undefined) missing.push("budget.maxCostUsd");
  if (budget.maxTurns === undefined) missing.push("budget.maxTurns");
  if (budget.maxWallClockMs === undefined) missing.push("budget.maxWallClockMs");

  if (options.hasUI) missing.push("hasUI");

  return {
    active: missing.length === 0,
    missing,
    linkedWorktree,
    branch,
    runId,
    budget,
    env: envMetadata(),
  };
}

const normalizeCommand = (c: string) => c.trim().replace(/\s+/g, " ");

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Match a contained-mode bash allowlist pattern (`*` is a wildcard). */
export function matchesAllowedCommand(command: string, patterns: string[]): boolean {
  const normalized = normalizeCommand(command);
  if (!normalized) return false;
  return patterns.some((pattern) => {
    const p = normalizeCommand(pattern);
    if (!p) return false;
    if (p.includes("*")) {
      const re = new RegExp(`^${p.split("*").map(escapeRegex).join(".*")}$`);
      return re.test(normalized);
    }
    return normalized === p;
  });
}

export function isPushEnabled(configPush: boolean): boolean {
  const env = process.env.PI_HARNESS_PUSH_BRANCH;
  if (env === "1" || env === "true") return true;
  if (env === "0" || env === "false") return false;
  return configPush;
}

function isGitAddOrCommit(command: string): boolean {
  const invocations = collectGitInvocations(command);
  if (invocations.length === 0) return false;
  return invocations.every((inv) => inv.sub === "add" || inv.sub === "commit");
}

function isGitPush(command: string): boolean {
  const invocations = collectGitInvocations(command);
  return invocations.length > 0 && invocations.every((inv) => inv.sub === "push");
}

function gitWriteEscapesWorktree(command: string, cwd: string, worktreeRoot: string): string | null {
  const invocations = collectGitInvocations(command);
  for (const inv of invocations) {
    if (!isGitWriteSubcommand(inv.sub, inv.rest)) continue;
    if (cwd === UNRESOLVABLE_CD) {
      return `contained mode blocked git ${inv.sub} (could not verify target repository)`;
    }
    const resolved = resolveGitInvocationRepo(cwd, inv.targeting);
    if (!resolved) {
      return `contained mode blocked git ${inv.sub} (could not verify target repository)`;
    }
    const root = canonicalPath(worktreeRoot);
    const target = canonicalPath(resolved.workTree);
    if (target !== root && !isPathInsideRoot(target, root, root)) {
      return `contained mode blocked git ${inv.sub} targeting a repository outside the contained worktree`;
    }
    const expectedGitDir = worktreeGitDir(worktreeRoot);
    if (!expectedGitDir || canonicalPath(resolved.gitDir) !== expectedGitDir) {
      return `contained mode blocked git ${inv.sub} targeting a git dir outside the contained worktree`;
    }
    if (gitInvocationHasTargetOverride(inv.targeting) && target !== root) {
      return `contained mode blocked git ${inv.sub} targeting a repository outside the contained worktree`;
    }
  }
  return null;
}

/**
 * Best-effort contained-mode bash policy. Not a security boundary.
 * Read-only commands, configured checks, allowlisted patterns, git add/commit,
 * and opt-in contained-branch push pass. Destructive / unrecognized mutators
 * stay blocked unless allowlisted.
 */
export function evaluateContainedBash(
  command: string,
  options: {
    allowedCommands: string[];
    isCheckCommand: (command: string) => boolean;
    allowBranchPush: boolean;
    cwd?: string;
    worktreeRoot?: string;
  }
): ContainedBashDecision {
  const trimmed = command.trim();
  if (!trimmed) return { allow: true };

  const cwd = options.cwd ?? process.cwd();
  const worktreeRoot = options.worktreeRoot ?? cwd;

  const gitOps = analyzeGitOps(trimmed);
  if (gitOps.hasHookBypass || gitOps.setsSkipScan) {
    return {
      allow: false,
      reason: `contained mode blocked hook bypass (${gitOps.bypassReasons.join(", ") || "hook bypass"})`,
    };
  }

  const gitEscape = gitWriteEscapesWorktree(trimmed, cwd, worktreeRoot);
  if (gitEscape) return { allow: false, reason: gitEscape };

  if (options.isCheckCommand(trimmed)) return { allow: true };
  if (analyzeBashCommand(trimmed).isReadOnly) return { allow: true };
  if (matchesAllowedCommand(trimmed, options.allowedCommands)) return { allow: true };

  const segments = splitCommands(trimmed);
  if (segments.length > 1) {
    let segmentCwd = cwd;
    for (const segment of segments) {
      const decision = evaluateContainedBash(segment, { ...options, cwd: segmentCwd, worktreeRoot });
      if (!decision.allow) return decision;
      const next = containedCdTarget(segment, segmentCwd);
      if (next !== null) segmentCwd = next;
    }
    return { allow: true };
  }

  if (isGitAddOrCommit(trimmed)) return { allow: true };
  if (isGitPush(trimmed)) {
    if (options.allowBranchPush) return { allow: true };
    return {
      allow: false,
      reason:
        "contained mode blocked git push (push of agent/<runId> is opt-in via --push-branch or handoff.pushBranch)",
    };
  }

  const analysis = analyzeBashCommand(trimmed);
  return {
    allow: false,
    reason: `contained mode blocked mutating bash (${analysis.reason ?? "unrecognized or destructive command"})`,
  };
}

/** Sentinel used when `cd`/`pushd` cannot be resolved; later git writes fail closed. */
export const UNRESOLVABLE_CD = "/unresolvable-cd";

function containedCdTarget(segment: string, cwd: string): string | null {
  const tokens = segment.trim().split(/\s+/);
  if (tokens[0] !== "cd" && tokens[0] !== "pushd") return null;
  const rest = tokens.slice(1).filter((t) => t !== "--");
  const target = rest.find((t) => t === "-" || !t.startsWith("-"));
  if (!target || target === "-" || target.startsWith("$") || target.startsWith("~") || target.includes("$")) {
    return UNRESOLVABLE_CD;
  }
  if (cwd === UNRESOLVABLE_CD) return UNRESOLVABLE_CD;
  return canonicalPath(target.startsWith("/") ? target : `${cwd}/${target}`);
}

function worktreeGitDir(worktreeRoot: string): string | null {
  const r = git(worktreeRoot, ["rev-parse", "--absolute-git-dir"]);
  if (r.status !== 0 || !r.stdout) return null;
  return canonicalPath(r.stdout);
}

export function formatMissingRequirements(missing: ContainmentRequirement[]): string {
  return missing.join(", ");
}
