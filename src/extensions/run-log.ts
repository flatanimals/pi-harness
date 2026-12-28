/**
 * run-log.ts: logs each run's summary to a local JSONL file.
 *
 * Config-driven version that reads from harness.json:
 * - runLog.enabled: whether to log
 * - runLog.dir: directory for logs (default: .pi/runs), relative to the session cwd
 *
 * Records (one "start" and one "end" line per run, one file per day):
 * - Run start/end timestamps and duration
 * - Shared runId / sessionId (joined with usage-meter JSONL)
 * - Resolved effective budget at start
 * - Model and provider when known
 * - Files changed (git status at settle)
 * - Write/edit attempts that reached execution
 * - Approval decisions (from approval-gate)
 * - Blocks (from protected-paths, allowed-paths, secret-scan, ref-guard, budget-gate)
 * - Check results (from checks-gate, including optional eval)
 * - A "budget-exceeded" event when a hard budget trips
 * - A "containment-blocked" event when contained mode fails closed
 * - A "handoff" or "handoff-failed" event when the contained handoff gate runs
 * - Outcome (aborted or not)
 *
 * Other extensions report through pi.events (see events.ts), so there is no
 * shared module state beyond the task identity in lifecycle.ts. All entries
 * are passed through secret redaction.
 */

import { mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnChildEnv } from "../run/child-env.js";
import { getConfigPath } from "../config/loader.js";
import { getEffectiveConfig } from "./effective-config.js";
import { redactSecrets } from "../secret-scan/redact.js";
import { GIT_STATUS_ARGS, parsePorcelainZ } from "../utils/git-status.js";
import {
  HARNESS_EVENTS,
  type ApprovalEvent,
  type BlockEvent,
  type BudgetExceededEvent,
  type CheckEvent,
  type ContainmentBlockedEvent,
  type HandoffEvent,
} from "./events.js";
import { getBudgetSnapshot } from "./budget-gate.js";
import { modelProviderFromMessage } from "../usage/attribution.js";
import {
  beginTaskIdentity,
  onTaskStart,
  resolveModelProvider,
  resolveSessionId,
} from "./lifecycle.js";

interface RunLogEntry {
  timestamp: string;
  runId: string;
  sessionId: string;
  event:
    | "start"
    | "end"
    | "budget-exceeded"
    | "containment-blocked"
    | "approval-blocked"
    | "handoff"
    | "handoff-failed";
  data: Record<string, unknown>;
}

type Timestamped<T> = T & { timestamp: string };

interface RunState {
  runId: string;
  sessionId: string;
  startTime: string;
  model?: string;
  provider?: string;
  writeAttempts: Array<Timestamped<{ tool: string; path: string }>>;
  approvalDecisions: Array<Timestamped<ApprovalEvent>>;
  blocks: Array<Timestamped<BlockEvent>>;
  checkResults: Array<Timestamped<CheckEvent>>;
  budgetExceeded?: Timestamped<BudgetExceededEvent>;
  containmentBlocked?: Timestamped<ContainmentBlockedEvent>;
  approvalBlocked?: Timestamped<ApprovalEvent>;
  handoff?: Timestamped<HandoffEvent>;
}

export default function runLog(pi: ExtensionAPI): void {
  let run: RunState | null = null;
  let lastCwd = "";
  let lastLogDir = ".pi/runs";
  let lastLogEnabled = true;

  const record = <K extends "approvalDecisions" | "blocks" | "checkResults">(key: K) =>
    (data: unknown) => {
      if (!run) return;
      (run[key] as Array<unknown>).push({ ...(data as object), timestamp: new Date().toISOString() });
    };

  pi.events.on(HARNESS_EVENTS.approval, (data) => {
    record("approvalDecisions")(data);
    const payload = data as ApprovalEvent;
    if (payload.decision !== "blocked-headless" || !run) return;
    run.approvalBlocked = { ...payload, timestamp: new Date().toISOString() };
    if (!lastLogEnabled) return;
    writeLogEntry(lastCwd, lastLogDir, {
      timestamp: run.approvalBlocked.timestamp,
      runId: run.runId,
      sessionId: run.sessionId,
      event: "approval-blocked",
      data: {
        toolCallId: payload.toolCallId,
        tool: payload.tool,
        target: payload.target,
        decision: payload.decision,
      },
    });
  });
  pi.events.on(HARNESS_EVENTS.block, record("blocks"));
  pi.events.on(HARNESS_EVENTS.check, record("checkResults"));
  pi.events.on(HARNESS_EVENTS.containment, (data) => {
    if (!run) return;
    const payload = data as ContainmentBlockedEvent;
    run.containmentBlocked = { ...payload, timestamp: new Date().toISOString() };
    if (!lastLogEnabled) return;
    writeLogEntry(lastCwd, lastLogDir, {
      timestamp: run.containmentBlocked.timestamp,
      runId: run.runId,
      sessionId: run.sessionId,
      event: "containment-blocked",
      data: {
        missing: payload.missing,
        tool: payload.tool,
        target: payload.target,
        reason: payload.reason,
        branch: payload.branch ?? null,
        linkedWorktree: payload.linkedWorktree ?? false,
        env: payload.env ?? {},
      },
    });
  });
  const recordHandoff = (event: "handoff" | "handoff-failed") => (data: unknown) => {
    if (!run) return;
    const payload = data as HandoffEvent;
    run.handoff = { ...payload, timestamp: new Date().toISOString() };
    if (!lastLogEnabled) return;
    writeLogEntry(lastCwd, lastLogDir, {
      timestamp: run.handoff.timestamp,
      runId: run.runId,
      sessionId: run.sessionId,
      event,
      data: {
        status: payload.status,
        passed: payload.passed,
        branch: payload.branch,
        reason: payload.reason ?? null,
        checksReused: payload.checksReused,
        checksFailed: payload.checksFailed,
        evalsFailed: payload.evalsFailed,
        budgetRemaining: payload.budgetRemaining,
      },
    });
  };
  pi.events.on(HARNESS_EVENTS.handoff, recordHandoff("handoff"));
  pi.events.on(HARNESS_EVENTS.handoffFailed, recordHandoff("handoff-failed"));
  pi.events.on(HARNESS_EVENTS.budget, (data) => {
    if (!run) return;
    const payload = data as BudgetExceededEvent;
    run.budgetExceeded = { ...payload, timestamp: new Date().toISOString() };
    if (!lastLogEnabled) return;
    writeLogEntry(lastCwd, lastLogDir, {
      timestamp: run.budgetExceeded.timestamp,
      runId: run.runId,
      sessionId: run.sessionId,
      event: "budget-exceeded",
      data: {
        budget: payload.budget,
        reason: payload.reason,
        totals: payload.totals,
      },
    });
  });

  // One log entry pair per task (continuations and retries are the same run)
  onTaskStart(pi, async (_event, ctx) => {
    lastCwd = ctx.cwd;
    const config = getEffectiveConfig(ctx);
    lastLogEnabled = config.runLog.enabled;
    lastLogDir = config.runLog.dir;
    if (!config.runLog.enabled) {
      run = null;
      return;
    }

    const identity = beginTaskIdentity(resolveSessionId(ctx));
    const fromCtx = resolveModelProvider(ctx);
    run = {
      runId: identity.runId,
      sessionId: identity.sessionId,
      startTime: new Date().toISOString(),
      writeAttempts: [],
      approvalDecisions: [],
      blocks: [],
      checkResults: [],
    };
    if (fromCtx.model !== undefined) run.model = fromCtx.model;
    if (fromCtx.provider !== undefined) run.provider = fromCtx.provider;

    const startData: Record<string, unknown> = {
      cwd: ctx.cwd,
      configPath: getConfigPath(ctx.cwd),
      sessionId: run.sessionId,
      budget: getBudgetSnapshot().resolved,
    };
    if (run.model !== undefined) startData["model"] = run.model;
    if (run.provider !== undefined) startData["provider"] = run.provider;

    writeLogEntry(ctx.cwd, config.runLog.dir, {
      timestamp: run.startTime,
      runId: run.runId,
      sessionId: run.sessionId,
      event: "start",
      data: startData,
    });
  });

  // Capture model/provider from assistant messages when context had none yet
  pi.on("message_end", async (event) => {
    if (!run) return;
    const { model, provider } = modelProviderFromMessage(event.message);
    if (model !== "unknown") run.model = model;
    if (provider !== "unknown") run.provider = provider;
  });

  // Registered after the gates, so this only sees calls that were not blocked
  pi.on("tool_call", async (event) => {
    if (!run) return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;

    run.writeAttempts.push({
      tool: event.toolName,
      path: String((event.input as { path?: unknown }).path ?? ""),
      timestamp: new Date().toISOString(),
    });
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!run) return;
    const finished = run;
    run = null;

    const config = getEffectiveConfig(ctx);
    const gitResult = spawnSync("git", GIT_STATUS_ARGS, {
      cwd: ctx.cwd,
      encoding: "utf-8",
      env: spawnChildEnv(),
    });
    const changedFiles = gitResult.status === 0 ? parsePorcelainZ(gitResult.stdout ?? "") : [];

    const endData: Record<string, unknown> = {
      startTime: finished.startTime,
      duration: Date.now() - new Date(finished.startTime).getTime(),
      aborted: event.aborted,
      sessionId: finished.sessionId,
      changedFiles,
      writeAttempts: finished.writeAttempts,
      approvalDecisions: finished.approvalDecisions,
      blocks: finished.blocks,
      checkResults: finished.checkResults,
    };
    if (finished.budgetExceeded !== undefined) {
      endData["budgetExceeded"] = finished.budgetExceeded;
    }
    if (finished.containmentBlocked !== undefined) {
      endData["containmentBlocked"] = finished.containmentBlocked;
    }
    if (finished.approvalBlocked !== undefined) {
      endData["approvalBlocked"] = finished.approvalBlocked;
    }
    if (finished.handoff !== undefined) {
      endData["handoff"] = finished.handoff;
    }
    if (finished.model !== undefined) endData["model"] = finished.model;
    if (finished.provider !== undefined) endData["provider"] = finished.provider;

    writeLogEntry(ctx.cwd, config.runLog.dir, {
      timestamp: new Date().toISOString(),
      runId: finished.runId,
      sessionId: finished.sessionId,
      event: "end",
      data: endData,
    });
  });

  pi.registerCommand("run-log-show", {
    description: "Show the current run log status",
    handler: async (_args, ctx) => {
      const config = getEffectiveConfig(ctx);
      ctx.ui.notify(
        `Run log: ${config.runLog.enabled ? "enabled" : "disabled"}, dir: ${config.runLog.dir}, runId: ${run?.runId ?? "(no active run)"}`,
        "info"
      );
    },
  });
}

function writeLogEntry(cwd: string, dir: string, entry: RunLogEntry): void {
  try {
    const logDir = resolve(cwd, dir);
    mkdirSync(logDir, { recursive: true });

    const logFile = join(logDir, `${entry.runId.slice(0, 8)}.jsonl`);
    const payload = redactSecrets(JSON.stringify(entry));
    appendFileSync(logFile, payload + "\n");
  } catch (err) {
    console.warn(`[pi-harness] Failed to write run log: ${err instanceof Error ? err.message : String(err)}`);
  }
}
