/**
 * Token usage accounting types.
 */

export type TokenType = "input" | "output" | "cacheRead" | "cacheWrite" | "total";
export type Phase = "plan" | "build" | "verify" | "review" | "ship" | "none";
export type Outcome = "ok" | "error" | "blocked";
export type AttributionKind = "exact" | "estimated";

export interface UsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}

export interface ToolAttribution {
  tool: string;
  toolCallId: string;
  /** Output tokens from the issuing assistant message, split across parallel calls. */
  outputTokens: number;
  /** Input tokens this tool result adds to the next request. */
  resultInputTokens: number;
  resultInputKind: AttributionKind;
  /** Hash of tool args (no raw secrets). */
  argsHash: string;
  outcome: Outcome;
  phase: Phase;
  costUsd: number;
}

export interface TurnUsageRecord {
  /** Shared with run-log for the same task (join key). */
  runId: string;
  sessionId: string;
  turnIndex: number;
  model: string;
  provider: string;
  usage: UsageSnapshot;
  tools: ToolAttribution[];
  phase: Phase;
  timestamp: string;
}

export interface UsageConfig {
  enabled?: boolean;
  jsonl?: boolean;
  summary?: boolean;
  otel?: {
    enabled?: boolean;
    endpoint?: string;
  };
  prometheusTextfile?: string;
  extraToolLabels?: string[];
}

export interface UsageConfigResolved {
  enabled: boolean;
  jsonl: boolean;
  summary: boolean;
  otel: {
    enabled: boolean;
    endpoint: string;
  };
  prometheusTextfile: string;
  extraToolLabels: string[];
}

/** Fixed histogram buckets for tokens-per-tool-call. */
export const TOKEN_HISTOGRAM_BUCKETS = [
  10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000,
] as const;
