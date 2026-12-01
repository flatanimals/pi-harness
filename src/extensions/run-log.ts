/**
 * run-log.ts: logs each run's summary to a local JSONL file.
 *
 * Config-driven version that reads from harness.json:
 * - runLog.enabled: whether to log
 * - runLog.dir: directory for logs (default: .pi/runs)
 *
 * Records:
 * - Run start/end timestamps
 * - Files changed
 * - Approval decisions
 * - Check results
 * - Outcome (completed, aborted, etc.)
 */

import { mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getConfig, clearConfigCache, getCachedConfigPath } from "../config/loader.js";
import { redactSecrets } from "../secret-scan/redact.js";

interface RunLogEntry {
  timestamp: string;
  runId: string;
  event: "start" | "end" | "approval" | "check";
  data: Record<string, unknown>;
}

let runId = "";
let runStartTime = "";
let approvalDecisions: Array<{ path: string; decision: string; timestamp: string }> = [];
let checkResults: Array<{ component: string; checkType: string; success: boolean; timestamp: string }> = [];

export default function runLog(pi: ExtensionAPI): void {
  pi.on("agent_start", async () => {
    clearConfigCache();
    const config = getConfig(process.cwd());

    if (!config.runLog.enabled) return;

    runId = generateRunId();
    runStartTime = new Date().toISOString();
    approvalDecisions = [];
    checkResults = [];

    writeLogEntry(config.runLog.dir, {
      timestamp: runStartTime,
      runId,
      event: "start",
      data: {
        cwd: process.cwd(),
        configPath: getCachedConfigPath(),
      },
    });
  });

  pi.on("tool_call", async (event) => {
    const config = getConfig(process.cwd());
    if (!config.runLog.enabled) return;

    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const path = String((event.input as { path?: unknown }).path ?? "");

    approvalDecisions.push({
      path,
      decision: "attempted",
      timestamp: new Date().toISOString(),
    });
  });

  pi.on("agent_settled", async (event) => {
    const config = getConfig(process.cwd());
    if (!config.runLog.enabled) return;

    const gitResult = await pi.exec("git", ["status", "--porcelain"]);
    const changedFiles = gitResult.stdout
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);

    writeLogEntry(config.runLog.dir, {
      timestamp: new Date().toISOString(),
      runId,
      event: "end",
      data: {
        startTime: runStartTime,
        duration: Date.now() - new Date(runStartTime).getTime(),
        aborted: event.aborted,
        changedFiles,
        approvalDecisions,
        checkResults,
      },
    });
  });

  pi.registerCommand("run-log-show", {
    description: "Show the current run log status",
    handler: async (_args, ctx) => {
      const config = getConfig(process.cwd());
      ctx.ui.notify(
        `Run log: ${config.runLog.enabled ? "enabled" : "disabled"}, dir: ${config.runLog.dir}, runId: ${runId || "(no active run)"}`,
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

function writeLogEntry(dir: string, entry: RunLogEntry): void {
  try {
    const logDir = join(process.cwd(), dir);
    mkdirSync(logDir, { recursive: true });

    const logFile = join(logDir, `${entry.runId.slice(0, 8)}.jsonl`);
    const payload = redactSecrets(JSON.stringify(entry));
    appendFileSync(logFile, payload + "\n");
  } catch (err) {
    console.warn(`[pi-harness] Failed to write run log: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function recordCheckResult(component: string, checkType: string, success: boolean): void {
  checkResults.push({
    component,
    checkType,
    success,
    timestamp: new Date().toISOString(),
  });
}
