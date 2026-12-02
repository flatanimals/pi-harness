/**
 * run-log.ts: logs each run's summary to a local JSONL file.
 *
 * Config-driven version that reads from harness.json:
 * - runLog.enabled: whether to log
 * - runLog.dir: directory for logs (default: .pi/runs), relative to the session cwd
 *
 * Records (one "start" and one "end" line per run, one file per day):
 * - Run start/end timestamps and duration
 * - Files changed (git status at settle)
 * - Write/edit attempts that reached execution
 * - Approval decisions (from approval-gate)
 * - Blocks (from protected-paths and secret-scan)
 * - Check results (from checks-gate)
 * - Outcome (aborted or not)
 *
 * Other extensions report through pi.events (see events.ts), so there is no
 * shared module state. All entries are passed through secret redaction.
 */

import { mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getConfigPath } from "../config/loader.js";
import { getEffectiveConfig } from "./effective-config.js";
import { redactSecrets } from "../secret-scan/redact.js";
import { GIT_STATUS_ARGS, parsePorcelainZ } from "../utils/git-status.js";
import { HARNESS_EVENTS, type ApprovalEvent, type BlockEvent, type CheckEvent } from "./events.js";
import { onTaskStart } from "./lifecycle.js";

interface RunLogEntry {
  timestamp: string;
  runId: string;
  event: "start" | "end";
  data: Record<string, unknown>;
}

type Timestamped<T> = T & { timestamp: string };

interface RunState {
  runId: string;
  startTime: string;
  writeAttempts: Array<Timestamped<{ tool: string; path: string }>>;
  approvalDecisions: Array<Timestamped<ApprovalEvent>>;
  blocks: Array<Timestamped<BlockEvent>>;
  checkResults: Array<Timestamped<CheckEvent>>;
}

export default function runLog(pi: ExtensionAPI): void {
  let run: RunState | null = null;

  const record = <K extends "approvalDecisions" | "blocks" | "checkResults">(key: K) =>
    (data: unknown) => {
      if (!run) return;
      (run[key] as Array<unknown>).push({ ...(data as object), timestamp: new Date().toISOString() });
    };

  pi.events.on(HARNESS_EVENTS.approval, record("approvalDecisions"));
  pi.events.on(HARNESS_EVENTS.block, record("blocks"));
  pi.events.on(HARNESS_EVENTS.check, record("checkResults"));

  // One log entry pair per task (continuations and retries are the same run)
  onTaskStart(pi, async (_event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.runLog.enabled) {
      run = null;
      return;
    }

    run = {
      runId: generateRunId(),
      startTime: new Date().toISOString(),
      writeAttempts: [],
      approvalDecisions: [],
      blocks: [],
      checkResults: [],
    };

    writeLogEntry(ctx.cwd, config.runLog.dir, {
      timestamp: run.startTime,
      runId: run.runId,
      event: "start",
      data: {
        cwd: ctx.cwd,
        configPath: getConfigPath(ctx.cwd),
      },
    });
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
    const gitResult = await pi.exec("git", GIT_STATUS_ARGS, { cwd: ctx.cwd });
    const changedFiles = gitResult.code === 0 ? parsePorcelainZ(gitResult.stdout) : [];

    writeLogEntry(ctx.cwd, config.runLog.dir, {
      timestamp: new Date().toISOString(),
      runId: finished.runId,
      event: "end",
      data: {
        startTime: finished.startTime,
        duration: Date.now() - new Date(finished.startTime).getTime(),
        aborted: event.aborted,
        changedFiles,
        writeAttempts: finished.writeAttempts,
        approvalDecisions: finished.approvalDecisions,
        blocks: finished.blocks,
        checkResults: finished.checkResults,
      },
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

function generateRunId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const time = now.toISOString().slice(11, 19).replace(/:/g, "");
  const random = Math.random().toString(36).slice(2, 6);
  return `${date}-${time}-${random}`;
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
