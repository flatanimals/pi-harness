/**
 * Usage sinks: JSONL run log, end-of-session summary, OTLP, Prometheus textfile.
 */

import { appendFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactSecrets } from "../secret-scan/redact.js";
import { boundLabels, assertLabelCardinality } from "./labels.js";
import type { Phase, TokenType, TurnUsageRecord, UsageSnapshot } from "./types.js";
import { TOKEN_HISTOGRAM_BUCKETS } from "./types.js";

export interface MetricPoint {
  name: string;
  value: number;
  labels: Record<string, string>;
  kind: "counter" | "histogram";
}

export class MetricsRegistry {
  private counters = new Map<string, number>();
  private histograms = new Map<string, number[]>();
  private extraToolLabels: string[];

  constructor(extraToolLabels: string[] = []) {
    this.extraToolLabels = extraToolLabels;
  }

  private key(name: string, labels: Record<string, string>): string {
    const bounded = boundLabels(labels, this.extraToolLabels);
    assertLabelCardinality(bounded);
    const parts = Object.keys(bounded)
      .sort()
      .map((k) => `${k}=${bounded[k]}`);
    return `${name}|${parts.join(",")}`;
  }

  incCounter(name: string, value: number, labels: Record<string, string>): void {
    const k = this.key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + value);
  }

  observeHistogram(name: string, value: number, labels: Record<string, string>): void {
    const k = this.key(name, labels);
    const arr = this.histograms.get(k) ?? [];
    arr.push(value);
    this.histograms.set(k, arr);
  }

  recordTurn(record: TurnUsageRecord): void {
    const base = {
      model: record.model,
      provider: record.provider,
      phase: record.phase,
      outcome: "ok",
      tool: "other",
    };

    const tokenTypes: Array<[TokenType, number]> = [
      ["input", record.usage.input],
      ["output", record.usage.output],
      ["cacheRead", record.usage.cacheRead],
      ["cacheWrite", record.usage.cacheWrite],
      ["total", record.usage.total],
    ];

    for (const [token_type, value] of tokenTypes) {
      this.incCounter("pi_harness_tokens_total", value, { ...base, token_type });
    }
    this.incCounter("pi_harness_cost_usd_total", record.usage.cost, base);

    for (const tool of record.tools) {
      const labels = {
        model: record.model,
        provider: record.provider,
        tool: tool.tool,
        phase: tool.phase,
        outcome: tool.outcome,
      };
      this.incCounter("pi_harness_tool_calls_total", 1, labels);
      const tokensForCall = tool.outputTokens + tool.resultInputTokens;
      this.observeHistogram("pi_harness_tokens_per_tool_call", tokensForCall, labels);
      this.incCounter("pi_harness_tokens_total", tool.outputTokens, {
        ...labels,
        token_type: "output",
      });
      this.incCounter("pi_harness_tokens_total", tool.resultInputTokens, {
        ...labels,
        token_type: "input",
      });
      this.incCounter("pi_harness_cost_usd_total", tool.costUsd, labels);
    }
  }

  /** Prometheus text exposition (counters + histogram). */
  toPrometheusText(): string {
    const lines: string[] = [];
    lines.push("# HELP pi_harness_tokens_total Token counts by type");
    lines.push("# TYPE pi_harness_tokens_total counter");
    lines.push("# HELP pi_harness_cost_usd_total Estimated USD cost");
    lines.push("# TYPE pi_harness_cost_usd_total counter");
    lines.push("# HELP pi_harness_tool_calls_total Tool call count");
    lines.push("# TYPE pi_harness_tool_calls_total counter");
    lines.push("# HELP pi_harness_tokens_per_tool_call Tokens attributed per tool call");
    lines.push("# TYPE pi_harness_tokens_per_tool_call histogram");

    for (const [k, value] of this.counters) {
      const [name, labelStr] = splitKey(k);
      lines.push(`${name}{${labelStr}} ${value}`);
    }

    for (const [k, values] of this.histograms) {
      const [name, labelStr] = splitKey(k);
      const buckets = [...TOKEN_HISTOGRAM_BUCKETS];
      let cumulative = 0;
      for (const b of buckets) {
        cumulative += values.filter((v) => v <= b).length;
        // recount properly:
      }
      // Correct cumulative histogram
      let running = 0;
      for (const b of buckets) {
        running = values.filter((v) => v <= b).length;
        lines.push(`${name}_bucket{${labelStr},le="${b}"} ${running}`);
      }
      lines.push(`${name}_bucket{${labelStr},le="+Inf"} ${values.length}`);
      lines.push(`${name}_sum{${labelStr}} ${values.reduce((a, b) => a + b, 0)}`);
      lines.push(`${name}_count{${labelStr}} ${values.length}`);
    }

    return lines.join("\n") + "\n";
  }

  getCounterSnapshot(): Map<string, number> {
    return new Map(this.counters);
  }
}

function splitKey(k: string): [string, string] {
  const idx = k.indexOf("|");
  return [k.slice(0, idx), k.slice(idx + 1)];
}

export function writeJsonl(dir: string, runId: string, record: TurnUsageRecord): void {
  try {
    const logDir = join(process.cwd(), dir);
    mkdirSync(logDir, { recursive: true });
    const file = join(logDir, `${runId.slice(0, 8)}.usage.jsonl`);
    const safe = JSON.parse(redactSecrets(JSON.stringify({
      event: "usage",
      ...record,
      // session id is OK in JSONL (full detail) but NOT in metrics labels
    }))) as unknown;
    appendFileSync(file, JSON.stringify(safe) + "\n");
  } catch (err) {
    console.warn(
      `[pi-harness] Failed to write usage JSONL: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function formatSummary(
  totals: UsageSnapshot,
  records: TurnUsageRecord[]
): string {
  const byTool = new Map<
    string,
    { calls: number; output: number; input: number; cost: number }
  >();
  const costly: Array<{ tool: string; tokens: number; cost: number; argsHash: string }> = [];

  for (const rec of records) {
    for (const t of rec.tools) {
      const cur = byTool.get(t.tool) ?? { calls: 0, output: 0, input: 0, cost: 0 };
      cur.calls++;
      cur.output += t.outputTokens;
      cur.input += t.resultInputTokens;
      cur.cost += t.costUsd;
      byTool.set(t.tool, cur);
      costly.push({
        tool: t.tool,
        tokens: t.outputTokens + t.resultInputTokens,
        cost: t.costUsd,
        argsHash: t.argsHash,
      });
    }
  }

  costly.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  const top5 = costly.slice(0, 5);

  const toolRows = [...byTool.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .map(
      ([tool, s]) =>
        `  ${tool.padEnd(12)} calls=${s.calls}  out=${s.output}  in=${s.input}  cost=$${s.cost.toFixed(6)}`
    );

  const topRows = top5.map(
    (t, i) =>
      `  ${i + 1}. ${t.tool} tokens=${t.tokens} cost=$${t.cost.toFixed(6)} args=${t.argsHash}`
  );

  return [
    "=== Usage summary ===",
    `Totals: input=${totals.input} output=${totals.output} cacheRead=${totals.cacheRead} cacheWrite=${totals.cacheWrite} total=${totals.total} cost=$${totals.cost.toFixed(6)}`,
    "Per-tool:",
    ...(toolRows.length ? toolRows : ["  (no tool calls)"]),
    "Top 5 costly calls:",
    ...(topRows.length ? topRows : ["  (none)"]),
  ].join("\n");
}

export async function exportOtlp(
  endpoint: string,
  records: TurnUsageRecord[],
  extraToolLabels: string[]
): Promise<void> {
  // Minimal OTLP/HTTP JSON metrics export. Headers from env only.
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const auth = process.env["OTEL_EXPORTER_OTLP_HEADERS"];
  if (auth) {
    // Format: key=value,key2=value2
    for (const part of auth.split(",")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        headers[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      }
    }
  }

  const registry = new MetricsRegistry(extraToolLabels);
  for (const r of records) registry.recordTurn(r);

  // Build a minimal sum metrics payload (OTLP JSON)
  const dataPoints: unknown[] = [];
  for (const [k, value] of registry.getCounterSnapshot()) {
    const [name, labelStr] = splitKey(k);
    const attrs = labelStr.split(",").filter(Boolean).map((pair) => {
      const i = pair.indexOf("=");
      return {
        key: pair.slice(0, i),
        value: { stringValue: pair.slice(i + 1) },
      };
    });
    dataPoints.push({
      name,
      sum: {
        dataPoints: [
          {
            asDouble: value,
            attributes: attrs,
            timeUnixNano: String(Date.now() * 1e6),
          },
        ],
        aggregationTemporality: 2,
        isMonotonic: true,
      },
    });
  }

  const body = {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: "pi-harness" } }],
        },
        scopeMetrics: [{ metrics: dataPoints }],
      },
    ],
  };

  try {
    await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.warn(
      `[pi-harness] OTLP export failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function writePrometheusTextfile(path: string, registry: MetricsRegistry): void {
  try {
    const dir = dirname(path);
    if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
    writeFileSync(path, registry.toPrometheusText());
  } catch (err) {
    console.warn(
      `[pi-harness] Prometheus textfile write failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function detectPhaseFromPrompt(text: string): Phase {
  const t = text.toLowerCase();
  if (/\b\/plan\b/.test(t) || /\bphase:\s*plan\b/.test(t)) return "plan";
  if (/\b\/build\b/.test(t) || /\bphase:\s*build\b/.test(t)) return "build";
  if (/\b\/verify\b/.test(t) || /\bphase:\s*verify\b/.test(t)) return "verify";
  if (/\b\/review\b/.test(t) || /\bphase:\s*review\b/.test(t)) return "review";
  if (/\b\/ship\b/.test(t) || /\bphase:\s*ship\b/.test(t)) return "ship";
  return "none";
}

export function emptyUsage(): UsageSnapshot {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

export function addUsage(a: UsageSnapshot, b: UsageSnapshot): UsageSnapshot {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    total: a.total + b.total,
    cost: a.cost + b.cost,
  };
}

export function ensureRunLogDir(dir: string): void {
  const logDir = join(process.cwd(), dir);
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
}
