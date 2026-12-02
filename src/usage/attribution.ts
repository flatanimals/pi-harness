/**
 * Attribute assistant-message usage to tool calls.
 *
 * tool = output tokens of the issuing message (split across parallel calls)
 *      + input tokens its result adds to the next request
 *
 * Result input tokens: exact when provider/tool reports usage; otherwise
 * estimate ≈ ceil(chars / 4) and mark estimated.
 */

import { createHash } from "node:crypto";
import { redactSecrets } from "../secret-scan/redact.js";
import type {
  AttributionKind,
  Outcome,
  Phase,
  ToolAttribution,
  UsageSnapshot,
} from "./types.js";
import { normalizeToolLabel } from "./labels.js";

export function hashArgs(args: unknown): string {
  const raw = typeof args === "string" ? args : JSON.stringify(args ?? {});
  const redacted = redactSecrets(raw);
  return createHash("sha256").update(redacted).digest("hex").slice(0, 16);
}

/** Rough token estimate when exact counts are unavailable. Documented: chars/4. */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export interface PendingToolCall {
  toolCallId: string;
  toolName: string;
  args: unknown;
  phase: Phase;
}

export interface ToolResultInfo {
  toolCallId: string;
  toolName: string;
  /** Exact usage from tool_result.usage.input when available. */
  exactInputTokens?: number;
  /** Text content of the result for estimation. */
  resultText?: string;
  isError?: boolean;
  blocked?: boolean;
}

/**
 * Mark results of tool calls that a gate blocked (outcome "blocked").
 * Adds a result entry for blocked calls that produced none. Returns a new array.
 */
export function markBlocked(
  pending: PendingToolCall[],
  results: ToolResultInfo[],
  blockedIds: ReadonlySet<string>
): ToolResultInfo[] {
  const out = results.map((r) => (blockedIds.has(r.toolCallId) ? { ...r, blocked: true } : r));
  for (const p of pending) {
    if (blockedIds.has(p.toolCallId) && !out.some((r) => r.toolCallId === p.toolCallId)) {
      out.push({ toolCallId: p.toolCallId, toolName: p.toolName, blocked: true });
    }
  }
  return out;
}

export function splitOutputAcrossTools(
  outputTokens: number,
  toolCount: number
): number[] {
  if (toolCount <= 0) return [];
  const base = Math.floor(outputTokens / toolCount);
  const rem = outputTokens % toolCount;
  const shares: number[] = [];
  for (let i = 0; i < toolCount; i++) {
    shares.push(base + (i < rem ? 1 : 0));
  }
  return shares;
}

export function attributeTools(options: {
  usage: UsageSnapshot;
  pending: PendingToolCall[];
  results: ToolResultInfo[];
  extraToolLabels?: string[];
  /** Cost attributed to this turn's total; split across tools by output share. */
  turnCostUsd: number;
}): ToolAttribution[] {
  const { usage, pending, results, extraToolLabels = [], turnCostUsd } = options;
  if (pending.length === 0) return [];

  const outputShares = splitOutputAcrossTools(usage.output, pending.length);
  const resultById = new Map(results.map((r) => [r.toolCallId, r]));
  const totalOutput = usage.output || 1;

  return pending.map((p, i) => {
    const result = resultById.get(p.toolCallId);
    let resultInputTokens = 0;
    let resultInputKind: AttributionKind = "estimated";

    if (result?.exactInputTokens !== undefined) {
      resultInputTokens = result.exactInputTokens;
      resultInputKind = "exact";
    } else if (result?.resultText !== undefined) {
      resultInputTokens = estimateTokensFromText(result.resultText);
      resultInputKind = "estimated";
    }

    let outcome: Outcome = "ok";
    if (result?.blocked) outcome = "blocked";
    else if (result?.isError) outcome = "error";

    const outShare = outputShares[i] ?? 0;
    const costUsd = turnCostUsd * (outShare / totalOutput);

    return {
      tool: normalizeToolLabel(p.toolName, extraToolLabels),
      toolCallId: p.toolCallId,
      outputTokens: outShare,
      resultInputTokens,
      resultInputKind,
      argsHash: hashArgs(p.args),
      outcome,
      phase: p.phase,
      costUsd,
    };
  });
}

export function usageFromMessage(message: unknown): UsageSnapshot | null {
  const msg = message as {
    role?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { total?: number };
    };
    provider?: string;
    model?: string;
  };

  if (!msg || msg.role !== "assistant" || !msg.usage) return null;

  const u = msg.usage;
  return {
    input: u.input ?? 0,
    output: u.output ?? 0,
    cacheRead: u.cacheRead ?? 0,
    cacheWrite: u.cacheWrite ?? 0,
    total: u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
    cost: u.cost?.total ?? 0,
  };
}

export function modelProviderFromMessage(message: unknown): { model: string; provider: string } {
  const msg = message as { model?: string; provider?: string };
  return {
    model: msg.model ?? "unknown",
    provider: msg.provider ?? "unknown",
  };
}
