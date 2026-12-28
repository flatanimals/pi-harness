/**
 * Contained-run handoff: reuse checks-gate results when the tree is unchanged,
 * optionally run a selected eval union, and write a structured report.
 *
 * Dirty worktrees are never auto-committed. Push of `agent/<runId>` stays
 * opt-in and only after a ready handoff.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { HarnessConfigWithDefaults } from "../config/types.js";
import { defaultEvalConfigPath, loadEvalSuite, selectCases } from "../eval/loader.js";
import { runEvalSuite } from "../eval/runner.js";
import type { EvalCase } from "../eval/types.js";
import {
  changedFilesSince,
  computeWorktreeFingerprint,
  getLastChecksPass,
  runChecksSync,
  type CheckResult,
} from "../extensions/checks-gate.js";
import type { BudgetRemaining, BudgetSnapshot } from "../extensions/budget-gate.js";
import { getBudgetSnapshot } from "../extensions/budget-gate.js";
import { GIT_STATUS_ARGS, parsePorcelainZ } from "../utils/git-status.js";
import { spawnChildEnv } from "./child-env.js";
import {
  computeHandoffProvenance,
  withEvalSuiteHash,
  type HandoffProvenance,
} from "./provenance.js";
import { worktreeIsDirty, worktreeStatusSummary } from "./worktree.js";
import {
  agentHeadCommit,
  runFrozenReferenceTests,
  type FrozenReferenceSuite,
  type ReferenceTestRecord,
} from "./reference-tests.js";
import { evaluateAllowedPaths, listHiddenIndexPaths, pathIsAllowed } from "./allowed-paths.js";

export type HandoffStatus =
  | "blocked-at-handoff"
  | "budget-exceeded"
  | "ready"
  | "dirty-worktree"
  | "approval-blocked";

export interface HandoffCheckRecord {
  component: string;
  checkType: CheckResult["checkType"];
  success: boolean;
}

export interface HandoffEvalRecord {
  id: string;
  passed: boolean;
  error?: string;
}

export type HandoffReferenceTestRecord = ReferenceTestRecord;

export interface HandoffReport {
  status: HandoffStatus;
  passed: boolean;
  reason?: string;
  branch: string;
  worktreePath?: string;
  gitStatusSummary?: string;
  incompleteReason?: string;
  changedFiles: string[];
  checksRan: HandoffCheckRecord[];
  checksFailed: HandoffCheckRecord[];
  checksReused: boolean;
  evalsRan: HandoffEvalRecord[];
  evalsFailed: HandoffEvalRecord[];
  referenceTestsRan: HandoffReferenceTestRecord[];
  referenceTestsFailed: HandoffReferenceTestRecord[];
  budgetRemaining: { cost?: number; turns?: number; wallClock?: number };
  budgetSnapshot?: {
    resolved: BudgetSnapshot["resolved"];
    used: BudgetSnapshot["used"];
    remaining: BudgetRemaining;
    exceeded: boolean;
  };
  commitSummary?: string;
  diffSummary?: string;
  fingerprint: string;
  provenance: HandoffProvenance;
  /** Paths touched outside `--allow-path`. Present only when the scope check failed. */
  disallowedPaths?: string[];
  /** Present when `--allow-path` git inspection failed. */
  allowedPathInspectionError?: string;
  /** Tracked paths hidden with assume-unchanged or skip-worktree. */
  hiddenIndexPaths?: string[];
}

export interface HandoffEvalSelection {
  requireEval: boolean;
  evalTags: string[];
  evalCaseIds: string[];
}

export function handoffArtifactName(runId: string): string {
  return `${runId}.handoff.json`;
}

export function validateHandoffEvalSelection(handoff: HandoffEvalSelection): string | null {
  if (!handoff.requireEval) return null;
  const tags = handoff.evalTags.filter((t) => t.length > 0);
  const ids = handoff.evalCaseIds.filter((t) => t.length > 0);
  if (tags.length === 0 && ids.length === 0) {
    return "handoff.requireEval is true but neither handoff.evalTags nor handoff.evalCaseIds is set";
  }
  return null;
}

/**
 * Union of cases whose tags intersect `evalTags` and cases listed in `evalCaseIds`.
 * Unknown ids are a setup error, matching `selectCases`.
 */
export function selectHandoffEvalCases(
  cases: EvalCase[],
  selection: { evalTags?: string[]; evalCaseIds?: string[] }
): { ok: true; cases: EvalCase[] } | { ok: false; error: string } {
  const tags = selection.evalTags ?? [];
  const ids = selection.evalCaseIds ?? [];
  const selected = new Map<string, EvalCase>();

  if (ids.length > 0) {
    const byId = selectCases(cases, ids);
    if (!byId.ok) return byId;
    for (const evalCase of byId.cases) selected.set(evalCase.id, evalCase);
  }

  if (tags.length > 0) {
    const tagSet = new Set(tags);
    for (const evalCase of cases) {
      if ((evalCase.tags ?? []).some((tag) => tagSet.has(tag))) {
        selected.set(evalCase.id, evalCase);
      }
    }
  }

  return { ok: true, cases: [...selected.values()] };
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function toCheckRecords(results: Array<Pick<CheckResult, "component" | "checkType" | "success">>): HandoffCheckRecord[] {
  return results.map((r) => ({ component: r.component, checkType: r.checkType, success: r.success }));
}

export function readCheckResultsFromRunLog(cwd: string, logDir = ".pi/runs"): HandoffCheckRecord[] {
  const dir = resolve(cwd, logDir);
  if (!existsSync(dir)) return [];
  const latest: HandoffCheckRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl") || name.endsWith(".usage.jsonl")) continue;
    const text = readFileSync(join(dir, name), "utf-8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as {
          event?: string;
          data?: { checkResults?: Array<{ component?: unknown; checkType?: unknown; success?: unknown }> };
        };
        if (entry.event === "end" && Array.isArray(entry.data?.checkResults)) {
          latest.length = 0;
          for (const row of entry.data.checkResults) {
            if (
              typeof row.component === "string" &&
              (row.checkType === "test" ||
                row.checkType === "lint" ||
                row.checkType === "eval" ||
                row.checkType === "typecheck") &&
              typeof row.success === "boolean"
            ) {
              latest.push({ component: row.component, checkType: row.checkType, success: row.success });
            }
          }
        }
      } catch {
        // skip malformed lines
      }
    }
  }
  return latest;
}

export function writeHandoffReport(cwd: string, runId: string, report: HandoffReport, logDir = ".pi/runs"): string {
  const dir = resolve(cwd, logDir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, handoffArtifactName(runId));
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}

export function readHandoffReport(cwd: string, runId: string, logDir = ".pi/runs"): HandoffReport | null {
  const path = join(resolve(cwd, logDir), handoffArtifactName(runId));
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as HandoffReport;
  } catch {
    return null;
  }
}

function remainingBudget(snapshot: BudgetSnapshot): HandoffReport["budgetRemaining"] {
  const remaining: HandoffReport["budgetRemaining"] = {};
  if (snapshot.remaining.costUsd !== undefined) remaining.cost = snapshot.remaining.costUsd;
  if (snapshot.remaining.turns !== undefined) remaining.turns = snapshot.remaining.turns;
  if (snapshot.remaining.wallClockMs !== undefined) remaining.wallClock = snapshot.remaining.wallClockMs;
  return remaining;
}

function summaries(cwd: string, baseRef: string): { commitSummary: string; diffSummary: string } {
  const log = git(cwd, ["log", "--oneline", `${baseRef}..HEAD`]);
  const diff = git(cwd, ["diff", "--stat", baseRef]);
  return {
    commitSummary: (log.stdout || log.stderr).trim(),
    diffSummary: (diff.stdout || diff.stderr).trim(),
  };
}

export interface EvaluateHandoffOptions {
  cwd: string;
  repoRoot: string;
  runId: string;
  branch: string;
  baseRef: string;
  config: HarnessConfigWithDefaults;
  budgetExceeded?: boolean;
  budgetReason?: string;
  budgetSnapshot?: BudgetSnapshot;
  previous?: HandoffReport | null;
  runEvals?: boolean;
  approvalBlocked?: boolean;
  approvalReason?: string;
  /** Frozen launcher provenance. When omitted, computed from the supplied config. */
  provenance?: HandoffProvenance;
  trusted?: boolean;
  /** Original `--base-ref` when `baseRef` has already been resolved to a SHA. */
  provenanceBaseRef?: string;
  /** Frozen launcher reference suite. In-session handoff must not pass this. */
  referenceSuite?: FrozenReferenceSuite;
  /** When false, skip reference tests (budget or approval halt). Default true when a suite is present. */
  runReferenceTests?: boolean;
  /**
   * Frozen launcher `--allow-path` patterns. When omitted, falls back to
   * `provenance.allowedPaths`. Never read from `harness.json`.
   */
  allowedPaths?: string[];
}

function reusableChecks(fingerprint: string): { results: HandoffCheckRecord[]; reused: boolean } | null {
  // Only in-process checks-gate results are authoritative. Worktree handoff
  // JSON and run-log files are agent-writable and must not prove checks passed.
  const last = getLastChecksPass();
  if (last && last.fingerprint === fingerprint) {
    return { results: toCheckRecords(last.results), reused: true };
  }
  return null;
}

interface LastEvalsPass {
  fingerprint: string;
  ran: HandoffEvalRecord[];
}

let lastEvalsPass: LastEvalsPass | null = null;

/** Last in-process eval results, if any. Worktree handoff JSON is not authoritative. */
export function getLastEvalsPass(): LastEvalsPass | null {
  return lastEvalsPass ? { fingerprint: lastEvalsPass.fingerprint, ran: [...lastEvalsPass.ran] } : null;
}

/** Reset recorded eval attestation (tests and new tasks). */
export function resetHandoffEvalState(): void {
  lastEvalsPass = null;
}

function recordEvalsPass(fingerprint: string, ran: HandoffEvalRecord[]): void {
  lastEvalsPass = { fingerprint, ran: [...ran] };
}

function reusableEvals(fingerprint: string): HandoffEvalRecord[] | null {
  if (lastEvalsPass && lastEvalsPass.fingerprint === fingerprint && lastEvalsPass.ran.length > 0) {
    return [...lastEvalsPass.ran];
  }
  return null;
}

async function runSelectedEvals(
  repoRoot: string,
  config: HarnessConfigWithDefaults
): Promise<{ ok: true; ran: HandoffEvalRecord[] } | { ok: false; error: string }> {
  const configPath = defaultEvalConfigPath(repoRoot);
  const loaded = loadEvalSuite(configPath);
  if (!loaded.success) {
    return { ok: false, error: loaded.error };
  }
  const selected = selectHandoffEvalCases(loaded.cases, {
    evalTags: config.handoff.evalTags,
    evalCaseIds: config.handoff.evalCaseIds,
  });
  if (!selected.ok) return selected;
  if (selected.cases.length === 0) {
    return { ok: false, error: "handoff.requireEval selected no eval cases" };
  }
  const summary = await runEvalSuite(selected.cases, loaded.suite);
  return {
    ok: true,
    ran: summary.cases.map((c) => ({
      id: c.id,
      passed: c.passed,
      ...(c.error ? { error: c.error } : {}),
    })),
  };
}

/**
 * Evaluate handoff for a contained worktree. Reuses checks-gate results when
 * the fingerprint still matches; otherwise re-runs the configured checks.
 */
export async function evaluateHandoff(options: EvaluateHandoffOptions): Promise<HandoffReport> {
  const { cwd, config } = options;
  const ignore = [config.runLog.dir];
  const fingerprint = computeWorktreeFingerprint(cwd, ignore);
  const dirty = worktreeIsDirty(cwd, ignore);
  const gitStatusSummary = dirty ? worktreeStatusSummary(cwd, ignore) : "";
  const changedFiles = changedFilesSince(cwd, options.baseRef);
  const { commitSummary, diffSummary } = summaries(cwd, options.baseRef);
  const snapshot = options.budgetSnapshot ?? getBudgetSnapshot();

  const allowedPaths = options.allowedPaths ?? options.provenance?.allowedPaths ?? [];
  const frozenProvenance: HandoffProvenance = {
    ...(options.provenance ??
      computeHandoffProvenance({
        repoRoot: options.repoRoot,
        baseRef: options.provenanceBaseRef ?? options.baseRef,
        baseCommit: resolveBaseCommit(options.repoRoot, options.baseRef),
        config: options.config,
        trusted: options.trusted ?? false,
        ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
      })),
  };
  if (allowedPaths.length > 0) {
    frozenProvenance.allowedPaths = [...allowedPaths];
  }

  const report: HandoffReport = {
    status: "ready",
    passed: true,
    branch: options.branch,
    worktreePath: cwd,
    changedFiles,
    checksRan: [],
    checksFailed: [],
    checksReused: false,
    evalsRan: [],
    evalsFailed: [],
    referenceTestsRan: [],
    referenceTestsFailed: [],
    budgetRemaining: remainingBudget(snapshot),
    budgetSnapshot: {
      resolved: snapshot.resolved,
      used: snapshot.used,
      remaining: snapshot.remaining,
      exceeded: snapshot.exceeded,
    },
    commitSummary,
    diffSummary,
    fingerprint,
    provenance: frozenProvenance,
  };

  const scope =
    allowedPaths.length > 0
      ? evaluateAllowedPaths({
          cwd,
          baseCommit: frozenProvenance.baseCommit || options.baseRef,
          allowedPaths,
          ignorePrefixes: ignore,
        })
      : { disallowedPaths: [] as string[] };
  if (scope.disallowedPaths.length > 0) {
    report.disallowedPaths = scope.disallowedPaths;
  }
  if (scope.error) {
    report.allowedPathInspectionError = scope.error;
  }

  const hidden = listHiddenIndexPaths(cwd);
  if (!hidden.ok) {
    report.allowedPathInspectionError = hidden.error;
  } else if (hidden.paths.length > 0) {
    report.hiddenIndexPaths = hidden.paths;
    if (allowedPaths.length > 0) {
      const extra = hidden.paths.filter((path) => !pathIsAllowed(path, allowedPaths));
      if (extra.length > 0) {
        const merged = new Set([...(report.disallowedPaths ?? []), ...extra]);
        report.disallowedPaths = [...merged].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
    }
  }

  if (options.budgetExceeded || snapshot.exceeded) {
    report.status = "budget-exceeded";
    report.passed = false;
    report.reason = options.budgetReason ?? snapshot.reason ?? "budget exceeded";
    if (dirty) {
      report.gitStatusSummary = gitStatusSummary;
      report.incompleteReason = `uncommitted files are not on ${options.branch}`;
    }
    return report;
  }

  if (options.approvalBlocked) {
    report.status = "approval-blocked";
    report.passed = false;
    report.reason = options.approvalReason ?? "headless approval blocked writes";
    if (dirty) {
      report.gitStatusSummary = gitStatusSummary;
      report.incompleteReason = `uncommitted files are not on ${options.branch}`;
    }
    return report;
  }

  if (config.handoff.requireChecks) {
    const reused = reusableChecks(fingerprint);
    if (reused) {
      report.checksRan = reused.results;
      report.checksReused = reused.reused;
    } else {
      const ran = runChecksSync(cwd, config, changedFiles);
      report.checksRan = toCheckRecords(ran);
      report.checksReused = false;
    }
    report.checksFailed = report.checksRan.filter((c) => !c.success);
  }

  if (config.handoff.requireEval && options.runEvals !== false) {
    const selectionError = validateHandoffEvalSelection(config.handoff);
    if (selectionError) {
      report.status = "blocked-at-handoff";
      report.passed = false;
      report.reason = selectionError;
      return report;
    }
    const reusedEvals = reusableEvals(fingerprint);
    if (reusedEvals) {
      report.evalsRan = reusedEvals;
      report.evalsFailed = reusedEvals.filter((e) => !e.passed);
    } else {
      const evals = await runSelectedEvals(options.repoRoot, config);
      if (!evals.ok) {
        report.status = "blocked-at-handoff";
        report.passed = false;
        report.reason = evals.error;
        return report;
      }
      report.evalsRan = evals.ran;
      report.evalsFailed = evals.ran.filter((e) => !e.passed);
      recordEvalsPass(fingerprint, evals.ran);
    }
    if (!options.provenance?.evalSuiteSha256) {
      report.provenance = withEvalSuiteHash(
        report.provenance,
        options.repoRoot,
        report.evalsRan.length > 0
      );
    }
  }

  if (options.referenceSuite && options.runReferenceTests !== false) {
    const head = agentHeadCommit(cwd);
    if (!head) {
      report.status = "blocked-at-handoff";
      report.passed = false;
      report.reason = "reference tests could not resolve the agent HEAD commit";
      return report;
    }
    try {
      const reference = await runFrozenReferenceTests({
        repoRoot: options.repoRoot,
        commit: head,
        suite: options.referenceSuite,
        defaultTimeoutMs: config.checks.defaultTimeout,
      });
      report.referenceTestsRan = reference.ran;
      report.referenceTestsFailed = reference.failed;
    } catch (err) {
      const failed = {
        command: "(reference tests)",
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
      report.referenceTestsRan = [failed];
      report.referenceTestsFailed = [failed];
    }
  }

  if (
    report.checksFailed.length > 0 ||
    report.evalsFailed.length > 0 ||
    report.referenceTestsFailed.length > 0 ||
    (report.disallowedPaths && report.disallowedPaths.length > 0) ||
    Boolean(scope.error) ||
    Boolean(report.allowedPathInspectionError) ||
    Boolean(report.hiddenIndexPaths && report.hiddenIndexPaths.length > 0)
  ) {
    report.status = "blocked-at-handoff";
    report.passed = false;
    const parts: string[] = [];
    if (report.checksFailed.length > 0) {
      parts.push(
        `checks failed: ${report.checksFailed.map((c) => `${c.component} ${c.checkType}`).join(", ")}`
      );
    }
    if (report.evalsFailed.length > 0) {
      parts.push(`evals failed: ${report.evalsFailed.map((e) => e.id).join(", ")}`);
    }
    if (report.referenceTestsFailed.length > 0) {
      parts.push(
        `reference tests failed: ${report.referenceTestsFailed.map((t) => t.command).join(", ")}`
      );
    }
    if (scope.error) {
      parts.push(scope.error);
    }
    if (report.disallowedPaths && report.disallowedPaths.length > 0) {
      parts.push(`paths outside --allow-path: ${report.disallowedPaths.join(", ")}`);
    }
    if (report.hiddenIndexPaths && report.hiddenIndexPaths.length > 0) {
      parts.push(`index bits hide tracked paths: ${report.hiddenIndexPaths.join(", ")}`);
    }
    if (report.allowedPathInspectionError && !scope.error) {
      parts.push(report.allowedPathInspectionError);
    }
    report.reason = parts.join("; ");
  }

  if (dirty) {
    report.status = report.status === "ready" ? "dirty-worktree" : report.status;
    report.passed = false;
    report.gitStatusSummary = gitStatusSummary;
    report.incompleteReason = `uncommitted files are not on ${options.branch}`;
    if (!report.reason) {
      report.reason = report.incompleteReason;
    }
  }

  if (report.status === "ready") {
    report.passed = true;
    report.reason = "handoff ready";
  }

  return report;
}

export function formatHandoffReport(report: HandoffReport): string {
  const lines = [
    `handoff ${report.status}`,
    `branch ${report.branch}`,
    `passed ${report.passed}`,
  ];
  if (report.reason) lines.push(`reason ${report.reason}`);
  if (report.provenance) {
    const shortCommit = report.provenance.baseCommit.slice(0, 12);
    const shortConfig = report.provenance.effectiveConfigSha256.slice(0, 12);
    const reference = report.provenance.referenceSuiteSha256
      ? ` referenceSuiteSha256=${report.provenance.referenceSuiteSha256.slice(0, 12)}`
      : "";
    const allowed =
      report.provenance.allowedPaths && report.provenance.allowedPaths.length > 0
        ? ` allowedPaths=${report.provenance.allowedPaths.join(",")}`
        : "";
    lines.push(
      `provenance harnessVersion=${report.provenance.harnessVersion} baseCommit=${shortCommit} effectiveConfigSha256=${shortConfig}${reference}${allowed}`
    );
  }
  if (report.disallowedPaths && report.disallowedPaths.length > 0) {
    lines.push(`disallowedPaths ${report.disallowedPaths.join(", ")}`);
  }
  if (report.allowedPathInspectionError) {
    lines.push(`allowedPathInspectionError ${report.allowedPathInspectionError}`);
  }
  if (report.hiddenIndexPaths && report.hiddenIndexPaths.length > 0) {
    lines.push(`hiddenIndexPaths ${report.hiddenIndexPaths.join(", ")}`);
  }
  if ((report.referenceTestsRan ?? []).length > 0) {
    lines.push(
      `reference tests ran ${report.referenceTestsRan.length} failed ${(report.referenceTestsFailed ?? []).length}`
    );
  }
  if (report.worktreePath) lines.push(`worktree ${report.worktreePath}`);
  if (report.incompleteReason) lines.push(report.incompleteReason);
  if (report.gitStatusSummary) lines.push(report.gitStatusSummary);
  lines.push(`checks reused ${report.checksReused}`);
  lines.push(
    `budget remaining cost=${report.budgetRemaining.cost ?? "unlimited"} turns=${report.budgetRemaining.turns ?? "unlimited"} wallClock=${report.budgetRemaining.wallClock ?? "unlimited"}`
  );
  return lines.join("\n");
}

export function dirtyWorktreeInstructions(worktreePath: string, branch: string, status: string): string[] {
  const lines = [
    `handoff incomplete: uncommitted files are not on ${branch}`,
    `worktree left on disk: ${worktreePath}`,
  ];
  if (status) lines.push(status);
  lines.push("remove leftover worktrees with: pi-harness run prune");
  return lines;
}

/** True when the current tree still matches a recorded checks-gate fingerprint. */
export function checksFingerprintMatches(
  cwd: string,
  fingerprint: string,
  ignorePrefixes: string[] = [".pi/runs"]
): boolean {
  return computeWorktreeFingerprint(cwd, ignorePrefixes) === fingerprint;
}

export function listChangedFiles(cwd: string): string[] {
  const status = spawnSync("git", GIT_STATUS_ARGS, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  return status.status === 0 ? parsePorcelainZ(status.stdout ?? "") : [];
}

function resolveBaseCommit(repoRoot: string, baseRef: string): string {
  if (/^[0-9a-f]{40,64}$/i.test(baseRef)) return baseRef;
  const resolved = git(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  return resolved.status === 0 ? resolved.stdout.trim() : baseRef;
}
