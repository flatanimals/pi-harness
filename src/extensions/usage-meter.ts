/**
 * usage-meter.ts: capture Pi token usage and attribute it to session/turn/tool.
 *
 * Sinks: JSONL (run log), end-of-session summary, optional OTLP, optional Prometheus textfile.
 * Metric labels are cardinality-bounded (model, provider, tool, token_type, phase, outcome).
 *
 * Shares `runId` / `sessionId` with run-log via beginTaskIdentity so usage JSONL
 * can be joined to task outcome logs.
 */

import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import {
  attributeTools,
  markBlocked,
  usageFromMessage,
  modelProviderFromMessage,
  type PendingToolCall,
  type ToolResultInfo,
  type TurnUsageRecord,
  type Phase,
  MetricsRegistry,
  writeJsonl,
  formatSummary,
  exportOtlp,
  writePrometheusTextfile,
  detectPhaseFromPrompt,
  emptyUsage,
  addUsage,
} from "../usage/index.js";
import {
  beginTaskIdentity,
  onTaskStart,
  resolveSessionId,
} from "./lifecycle.js";
import { HARNESS_EVENTS, type ApprovalEvent } from "./events.js";
import type { UsageSnapshot } from "../usage/types.js";

/** Live task totals. Budget-gate may read this; it is not scraped from JSONL. */
let liveTotals: UsageSnapshot = emptyUsage();

export function getUsageMeterSnapshot(): UsageSnapshot {
  return { ...liveTotals };
}

export default function usageMeter(pi: ExtensionAPI): void {
  let runId = "";
  let sessionId = "";
  let phase: Phase = "none";
  let pending: PendingToolCall[] = [];
  let results: ToolResultInfo[] = [];
  let records: TurnUsageRecord[] = [];
  let totals = emptyUsage();
  let registry = new MetricsRegistry();
  let currentTurn = 0;
  /** Tool calls blocked by a gate (protected paths, secret scan, approval). */
  let blockedIds = new Set<string>();
  /**
   * Assistant usage captured on `message_end` before that turn's tools run.
   * Pi's real order is: turn_start → assistant message_end → tools → turn_end.
   * Attributing on the issuing `message_end` sees an empty pending list.
   */
  let openTurn: {
    usage: UsageSnapshot;
    model: string;
    provider: string;
    turnIndex: number;
  } | null = null;

  const finalizeOpenTurn = (cwd: string, jsonl: boolean, logDir: string, extraToolLabels: string[]) => {
    if (!openTurn) return;
    const tools = attributeTools({
      usage: openTurn.usage,
      pending,
      results: markBlocked(pending, results, blockedIds),
      extraToolLabels,
      turnCostUsd: openTurn.usage.cost,
    });
    const record: TurnUsageRecord = {
      runId,
      sessionId,
      turnIndex: openTurn.turnIndex,
      model: openTurn.model,
      provider: openTurn.provider,
      usage: openTurn.usage,
      tools,
      phase,
      timestamp: new Date().toISOString(),
    };
    records.push(record);
    registry.recordTurn(record);
    if (jsonl) {
      writeJsonl(cwd, logDir, runId, record);
    }
    openTurn = null;
    pending = [];
    results = [];
  };

  const recordBlocked = (data: unknown) => {
    const id = (data as { toolCallId?: unknown }).toolCallId;
    if (typeof id === "string" && id) blockedIds.add(id);
  };
  pi.events.on(HARNESS_EVENTS.block, recordBlocked);
  pi.events.on(HARNESS_EVENTS.approval, (data) => {
    if ((data as ApprovalEvent).decision !== "approved") recordBlocked(data);
  });

  // Totals cover the whole task, including continuations and retries
  onTaskStart(pi, async (_event, ctx) => {
    const config = getEffectiveConfig(ctx);
    liveTotals = emptyUsage();
    if (!config.usage.enabled) return;

    const identity = beginTaskIdentity(resolveSessionId(ctx));
    runId = identity.runId;
    sessionId = identity.sessionId;
    phase = "none";
    pending = [];
    results = [];
    records = [];
    totals = emptyUsage();
    liveTotals = emptyUsage();
    registry = new MetricsRegistry(config.usage.extraToolLabels);
    currentTurn = 0;
    blockedIds = new Set();
    openTurn = null;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;
    if (event.messageType === "user" && "prompt" in event) {
      phase = detectPhaseFromPrompt(String(event.prompt ?? ""));
    }
  });

  pi.on("turn_start", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;
    finalizeOpenTurn(ctx.cwd, config.usage.jsonl, config.runLog.dir, config.usage.extraToolLabels);
    currentTurn = event.turnIndex;
    pending = [];
    results = [];
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;
    pending.push({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
      phase,
    });
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;

    let resultText = "";
    const result = event.result as { content?: Array<{ type?: string; text?: string }> } | string | undefined;
    if (typeof result === "string") {
      resultText = result;
    } else if (result && Array.isArray(result.content)) {
      resultText = result.content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text!)
        .join("\n");
    } else if (result) {
      try {
        resultText = JSON.stringify(result);
      } catch {
        resultText = "";
      }
    }

    results.push({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      resultText,
      isError: event.isError,
    });
  });

  pi.on("tool_result", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;

    const existing = results.find((r) => r.toolCallId === event.toolCallId);
    const exact = event.usage?.input;
    const text =
      event.content
        ?.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof (c as { text?: string }).text === "string")
        .map((c) => c.text)
        .join("\n") ?? "";

    if (existing) {
      if (exact !== undefined) existing.exactInputTokens = exact;
      if (text) existing.resultText = text;
      if (event.isError) existing.isError = true;
    } else {
      const info: ToolResultInfo = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        resultText: text,
        isError: event.isError,
      };
      if (exact !== undefined) info.exactInputTokens = exact;
      results.push(info);
    }
  });

  pi.on("message_end", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;

    const usage = usageFromMessage(event.message);
    if (!usage) return;

    // A later assistant message in the same task means the previous turn's
    // tools have finished (tests emit tools between two message_end events).
    finalizeOpenTurn(ctx.cwd, config.usage.jsonl, config.runLog.dir, config.usage.extraToolLabels);

    const { model, provider } = modelProviderFromMessage(event.message);
    totals = addUsage(totals, usage);
    liveTotals = totals;
    openTurn = { usage, model, provider, turnIndex: currentTurn };
  });

  pi.on("turn_end", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;

    if (openTurn) {
      if (pending.length === 0 && Array.isArray(event.toolResults) && event.toolResults.length > 0) {
        for (const tr of event.toolResults) {
          const text =
            tr.content
              ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n") ?? "";
          const toolCallId = (tr as { toolCallId?: string }).toolCallId ?? "";
          pending.push({ toolCallId, toolName: tr.toolName, args: {}, phase });
          const info: ToolResultInfo = {
            toolCallId,
            toolName: tr.toolName,
            resultText: text,
            isError: tr.isError,
          };
          if (tr.usage?.input !== undefined) info.exactInputTokens = tr.usage.input;
          results.push(info);
        }
      }
      finalizeOpenTurn(ctx.cwd, config.usage.jsonl, config.runLog.dir, config.usage.extraToolLabels);
      return;
    }

    // Fallback: if message_end didn't fire with usage, try turn_end message
    const usage = usageFromMessage(event.message);
    if (usage && records.every((r) => r.turnIndex !== event.turnIndex)) {
      const { model, provider } = modelProviderFromMessage(event.message);
      const toolResults: ToolResultInfo[] = (event.toolResults ?? []).map((tr) => {
        const text =
          tr.content
            ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
            .map((c) => c.text)
            .join("\n") ?? "";
        const info: ToolResultInfo = {
          toolCallId: (tr as { toolCallId?: string }).toolCallId ?? "",
          toolName: tr.toolName,
          resultText: text,
          isError: tr.isError,
        };
        if (tr.usage?.input !== undefined) info.exactInputTokens = tr.usage.input;
        return info;
      });

      const pendingFromResults: PendingToolCall[] = toolResults.map((r) => ({
        toolCallId: r.toolCallId,
        toolName: r.toolName,
        args: {},
        phase,
      }));

      const tools = attributeTools({
        usage,
        pending: pendingFromResults,
        results: markBlocked(pendingFromResults, toolResults, blockedIds),
        extraToolLabels: config.usage.extraToolLabels,
        turnCostUsd: usage.cost,
      });

      const record: TurnUsageRecord = {
        runId,
        sessionId,
        turnIndex: event.turnIndex,
        model,
        provider,
        usage,
        tools,
        phase,
        timestamp: new Date().toISOString(),
      };
      records.push(record);
      totals = addUsage(totals, usage);
      liveTotals = totals;
      registry.recordTurn(record);
      if (config.usage.jsonl) {
        writeJsonl(ctx.cwd, config.runLog.dir, runId, record);
      }
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const config = getEffectiveConfig(ctx);
    if (!config.usage.enabled) return;

    finalizeOpenTurn(ctx.cwd, config.usage.jsonl, config.runLog.dir, config.usage.extraToolLabels);

    if (config.usage.summary) {
      const summary = formatSummary(totals, records);
      if (ctx.hasUI) {
        ctx.ui.notify(summary, "info");
      } else {
        console.log(summary);
      }
      try {
        writeJsonl(ctx.cwd, config.runLog.dir, runId, {
          runId,
          sessionId,
          turnIndex: -1,
          model: "summary",
          provider: "summary",
          usage: totals,
          tools: [],
          phase,
          timestamp: new Date().toISOString(),
        });
      } catch {
        // ignore
      }
    }

    if (config.usage.otel.enabled && config.usage.otel.endpoint) {
      await exportOtlp(config.usage.otel.endpoint, records, config.usage.extraToolLabels);
    }

    if (config.usage.prometheusTextfile) {
      writePrometheusTextfile(resolve(ctx.cwd, config.usage.prometheusTextfile), registry);
    }
  });

  pi.registerCommand("usage-show", {
    description: "Show usage totals for the current run",
    handler: async (_args, ctx) => {
      ctx.ui.notify(formatSummary(totals, records), "info");
    },
  });
}
