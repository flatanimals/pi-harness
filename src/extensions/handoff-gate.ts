/**
 * handoff-gate.ts: fail-closed handoff for contained runs.
 *
 * Primary trigger is `agent_before_settle`, after checks-gate. Remaining check
 * failures become `blocked-at-handoff` instead of a silent settle. Checks are
 * not re-run when checks-gate already produced results for an unchanged tree.
 *
 * Secondary trigger is `git push` of `agent/<runId>`: reuse the last handoff
 * result and block the push when checks or evals failed. Push stays opt-in
 * even after a successful handoff.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import { onTaskStart } from "./lifecycle.js";
import { getBudgetSnapshot, isBudgetExceeded } from "./budget-gate.js";
import { checksRequestedContinue } from "./checks-gate.js";
import { HARNESS_EVENTS, type ApprovalEvent, type BlockEvent, type HandoffEvent } from "./events.js";
import { collectGitInvocations } from "../secret-scan/git-ops.js";
import { currentGitBranch, evaluateContainmentActivation } from "../run/containment.js";
import {
  checksFingerprintMatches,
  evaluateHandoff,
  formatHandoffReport,
  readHandoffReport,
  writeHandoffReport,
  type HandoffReport,
} from "../run/handoff.js";
import { CONTAINED_BRANCH_PREFIX } from "../run/worktree.js";
import { parseStampedProvenance } from "../run/provenance.js";
import { readSessionAllowedPathState } from "../run/allowed-paths.js";

let lastReport: HandoffReport | null = null;
let approvalBlocked = false;

export function getLastHandoffReport(): HandoffReport | null {
  return lastReport;
}

export function resetHandoffState(): void {
  lastReport = null;
  approvalBlocked = false;
}

function isContainedSession(cwd: string, hasUI: boolean): boolean {
  return evaluateContainmentActivation({ cwd, hasUI }).active;
}

function isPushOfContainedBranch(command: string, branch: string | null): boolean {
  if (!branch || !branch.startsWith(CONTAINED_BRANCH_PREFIX)) return false;
  return collectGitInvocations(command).some((inv) => inv.sub === "push");
}

/**
 * Launcher-owned reference tests run after the Pi session. In-session settle
 * must not treat a checks-only pass as a ready handoff or authorize git push.
 */
function launcherReferenceTestsConfigured(): boolean {
  if (process.env.PI_HARNESS_REFERENCE_TESTS === "1") return true;
  const stamped = parseStampedProvenance(process.env.PI_HARNESS_PROVENANCE);
  return typeof stamped?.referenceSuiteSha256 === "string" && stamped.referenceSuiteSha256.length > 0;
}

function withholdReadyUntilLauncherReferenceTests(report: HandoffReport): HandoffReport {
  if (!launcherReferenceTestsConfigured()) return report;
  if (report.status !== "ready") return report;
  return {
    ...report,
    status: "blocked-at-handoff",
    passed: false,
    reason: "launcher reference tests have not run",
  };
}

function emitReport(pi: ExtensionAPI, report: HandoffReport): void {
  const payload: HandoffEvent = {
    status: report.status,
    passed: report.passed,
    branch: report.branch,
    checksReused: report.checksReused,
    checksFailed: report.checksFailed,
    evalsFailed: report.evalsFailed,
    budgetRemaining: report.budgetRemaining,
  };
  if (report.reason !== undefined) payload.reason = report.reason;
  pi.events.emit(report.passed ? HARNESS_EVENTS.handoff : HARNESS_EVENTS.handoffFailed, payload);
}

export default function handoffGate(pi: ExtensionAPI): void {
  pi.events.on(HARNESS_EVENTS.approval, (data) => {
    if ((data as ApprovalEvent).decision === "blocked-headless") approvalBlocked = true;
  });

  onTaskStart(pi, () => {
    lastReport = null;
    approvalBlocked = false;
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    if (!isContainedSession(ctx.cwd, ctx.hasUI)) return undefined;
    if (checksRequestedContinue()) return undefined;

    const config = getEffectiveConfig(ctx);
    const branch = currentGitBranch(ctx.cwd) ?? process.env.PI_HARNESS_BRANCH ?? "agent/unknown";
    const runId =
      process.env.PI_HARNESS_RUN_ID ??
      (branch.startsWith(CONTAINED_BRANCH_PREFIX) ? branch.slice(CONTAINED_BRANCH_PREFIX.length) : "unknown");
    const baseRef = process.env.PI_HARNESS_BASE_REF ?? "HEAD";
    const budget = getBudgetSnapshot();
    const repoRoot = process.env.PI_HARNESS_REPO_ROOT ?? ctx.cwd;
    const stamped = parseStampedProvenance(process.env.PI_HARNESS_PROVENANCE);
    const allowedState = readSessionAllowedPathState();
    const allowedPaths = allowedState.invalid ? ["__invalid_allowed_paths__"] : allowedState.allowedPaths;

    const evaluated = await evaluateHandoff({
      cwd: ctx.cwd,
      repoRoot,
      runId,
      branch,
      baseRef,
      config,
      budgetExceeded: isBudgetExceeded(),
      ...(budget.reason !== undefined ? { budgetReason: budget.reason } : {}),
      budgetSnapshot: budget,
      previous: lastReport ?? readHandoffReport(ctx.cwd, runId, config.runLog.dir),
      approvalBlocked,
      trusted: ctx.isProjectTrusted(),
      provenanceBaseRef: baseRef,
      ...(stamped ? { provenance: stamped } : {}),
      ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
      // In-session settle records check reuse; evals run here when required so
      // a later push can reuse the same result. Reference tests stay launcher-only.
      runEvals: config.handoff.requireEval,
    });
    const report = withholdReadyUntilLauncherReferenceTests(evaluated);

    lastReport = report;
    if (config.runLog.enabled) {
      writeHandoffReport(ctx.cwd, runId, report, config.runLog.dir);
    }
    emitReport(pi, report);

    const text = formatHandoffReport(report);
    if (ctx.hasUI) ctx.ui.notify(text, report.passed ? "info" : "error");
    else if (report.passed) console.log(`[pi-harness] ${text.replace(/\n/g, " | ")}`);
    else console.error(`[pi-harness] ${text.replace(/\n/g, " | ")}`);

    return undefined;
  });

  pi.on("tool_call", async (event, ctx) => {
    if (ctx.hasUI) return undefined;
    if (event.toolName !== "bash") return undefined;
    if (!isContainedSession(ctx.cwd, ctx.hasUI)) return undefined;

    const command = String((event.input as { command?: unknown }).command ?? "");
    const branch = currentGitBranch(ctx.cwd);
    if (!isPushOfContainedBranch(command, branch)) return undefined;

    const config = getEffectiveConfig(ctx);
    const report = lastReport ?? (branch ? readHandoffReport(ctx.cwd, branch.slice(CONTAINED_BRANCH_PREFIX.length), config.runLog.dir) : null);
    const fingerprintFresh =
      !!report && checksFingerprintMatches(ctx.cwd, report.fingerprint, [config.runLog.dir]);
    const scopeClear = !report?.disallowedPaths || report.disallowedPaths.length === 0;
    if (
      !launcherReferenceTestsConfigured() &&
      report?.status === "ready" &&
      report.passed &&
      fingerprintFresh &&
      scopeClear
    ) {
      return undefined;
    }

    const reason = report
      ? report.status === "ready" && report.passed && !fingerprintFresh
        ? "handoff-gate blocked git push (handoff is stale; working tree changed)"
        : `handoff-gate blocked git push (${report.status}${report.reason ? `: ${report.reason}` : ""})`
      : "handoff-gate blocked git push (handoff has not passed)";
    const payload: BlockEvent = {
      source: "handoff-gate",
      toolCallId: event.toolCallId,
      tool: "bash",
      target: command,
      reason,
    };
    pi.events.emit(HARNESS_EVENTS.block, payload);
    return { block: true, reason };
  });
}
