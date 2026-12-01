import { describe, it, expect } from "vitest";
import { MetricsRegistry } from "./sinks.js";
import { TOKEN_HISTOGRAM_BUCKETS } from "./types.js";
import type { TurnUsageRecord } from "./types.js";

function record(tokensPerCall: number[]): TurnUsageRecord {
  return {
    sessionId: "s",
    turnIndex: 0,
    model: "m",
    provider: "p",
    phase: "none",
    timestamp: "t",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.5 },
    tools: tokensPerCall.map((t, i) => ({
      tool: "bash",
      toolCallId: `c${i}`,
      outputTokens: t,
      resultInputTokens: 0,
      resultInputKind: "estimated" as const,
      argsHash: "h",
      outcome: "ok" as const,
      phase: "none" as const,
      costUsd: 0,
    })),
  };
}

describe("MetricsRegistry.toPrometheusText", () => {
  it("emits cumulative histogram buckets, +Inf, sum and count", () => {
    const registry = new MetricsRegistry();
    const small = TOKEN_HISTOGRAM_BUCKETS[0]!;
    const big = TOKEN_HISTOGRAM_BUCKETS[TOKEN_HISTOGRAM_BUCKETS.length - 1]! + 1;
    registry.recordTurn(record([small, small, big]));

    const lines = registry.toPrometheusText().split("\n");
    const buckets = lines.filter((l) => l.startsWith("pi_harness_tokens_per_tool_call_bucket"));
    const counts = buckets.map((l) => Number(l.split(" ").pop()));

    expect(buckets).toHaveLength(TOKEN_HISTOGRAM_BUCKETS.length + 1);
    expect(counts[0]).toBe(2);
    expect(counts.at(-2)).toBe(2);
    expect(buckets.at(-1)).toContain('le="+Inf"');
    expect(counts.at(-1)).toBe(3);
    // Cumulative: never decreasing
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(lines).toContain(`pi_harness_tokens_per_tool_call_sum{model=m,outcome=ok,phase=none,provider=p,tool=bash} ${small * 2 + big}`);
    expect(lines).toContain("pi_harness_tokens_per_tool_call_count{model=m,outcome=ok,phase=none,provider=p,tool=bash} 3");
  });

  it("emits counters for tokens and cost", () => {
    const registry = new MetricsRegistry();
    registry.recordTurn(record([]));
    const text = registry.toPrometheusText();
    expect(text).toContain("pi_harness_cost_usd_total{");
    expect(text).toMatch(/pi_harness_tokens_total\{[^}]*token_type=input[^}]*\} 10/);
  });
});
