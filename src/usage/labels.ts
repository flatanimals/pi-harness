/**
 * Cardinality enforcement for usage metrics.
 *
 * Allowed labels ONLY: model, provider, tool, token_type, phase, outcome.
 * Never: session id, paths, commands, repo, user.
 */

import type { Outcome, Phase, TokenType } from "./types.js";

/** Closed set of Pi built-in tools + mcp + other. */
export const BUILTIN_TOOLS = new Set([
  "bash",
  "powershell",
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
]);

export const ALLOWED_LABEL_KEYS = new Set([
  "model",
  "provider",
  "tool",
  "token_type",
  "phase",
  "outcome",
]);

export const PHASES = new Set<Phase>(["plan", "build", "verify", "review", "ship", "none"]);
export const OUTCOMES = new Set<Outcome>(["ok", "error", "blocked"]);
export const TOKEN_TYPES = new Set<TokenType>(["input", "output", "cacheRead", "cacheWrite", "total"]);

export function normalizeToolLabel(toolName: string, extraWhitelist: string[] = []): string {
  if (BUILTIN_TOOLS.has(toolName)) return toolName;
  if (extraWhitelist.includes(toolName)) return toolName;
  if (toolName.startsWith("mcp__") || toolName.startsWith("mcp_")) return "mcp";
  return "other";
}

export function normalizePhase(raw: string | undefined | null): Phase {
  if (raw && PHASES.has(raw as Phase)) return raw as Phase;
  return "none";
}

export function normalizeOutcome(raw: string | undefined | null): Outcome {
  if (raw && OUTCOMES.has(raw as Outcome)) return raw as Outcome;
  return "ok";
}

export interface MetricLabels {
  model: string;
  provider: string;
  tool: string;
  token_type?: TokenType;
  phase: Phase;
  outcome: Outcome;
}

/** Bound and sanitize labels; drops unknown keys; clamps tool/phase/outcome. */
export function boundLabels(
  labels: Record<string, string>,
  extraToolLabels: string[] = []
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (!ALLOWED_LABEL_KEYS.has(key)) continue;
    let v = String(value ?? "").slice(0, 128);
    if (key === "tool") v = normalizeToolLabel(v, extraToolLabels);
    if (key === "phase") v = normalizePhase(v);
    if (key === "outcome") v = normalizeOutcome(v);
    if (key === "token_type" && !TOKEN_TYPES.has(v as TokenType)) continue;
    out[key] = v || "unknown";
  }
  // Ensure required low-cardinality defaults
  out["model"] = out["model"] ?? "unknown";
  out["provider"] = out["provider"] ?? "unknown";
  out["tool"] = out["tool"] ?? "other";
  out["phase"] = out["phase"] ?? "none";
  out["outcome"] = out["outcome"] ?? "ok";
  return out;
}

/** Assert label set size is bounded (for unit tests and runtime guards). */
export function assertLabelCardinality(labels: Record<string, string>): void {
  for (const key of Object.keys(labels)) {
    if (!ALLOWED_LABEL_KEYS.has(key)) {
      throw new Error(`Disallowed metric label: ${key}`);
    }
  }
}
