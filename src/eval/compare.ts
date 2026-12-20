/**
 * Multi-model / multi-trial aggregation and human comparison table.
 */

import { redactSecrets } from "../secret-scan/redact.js";
import type { CaseResult, EvalSummary, ModelAggregate } from "./types.js";

const DEFAULT_MODEL_LABEL = "(default)";

function modelKey(model: string | undefined): string {
  return model && model.length > 0 ? model : DEFAULT_MODEL_LABEL;
}

/** Aggregate case results by model for benchmarking reports. */
export function aggregateByModel(cases: readonly CaseResult[]): ModelAggregate[] {
  const buckets = new Map<
    string,
    {
      passed: number;
      total: number;
      rubricSum: number;
      rubricCount: number;
      input: number;
      output: number;
      totalTokens: number;
      costUsd: number;
      hasUsage: boolean;
      durationTotal: number;
    }
  >();

  for (const c of cases) {
    const key = modelKey(c.model);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        passed: 0,
        total: 0,
        rubricSum: 0,
        rubricCount: 0,
        input: 0,
        output: 0,
        totalTokens: 0,
        costUsd: 0,
        hasUsage: false,
        durationTotal: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.total += 1;
    if (c.passed) bucket.passed += 1;
    bucket.durationTotal += c.durationMs;
    if (c.rubric) {
      bucket.rubricSum += c.rubric.score;
      bucket.rubricCount += 1;
    }
    const usage = c.artifacts.usage;
    if (usage) {
      bucket.hasUsage = true;
      bucket.input += usage.inputTokens ?? 0;
      bucket.output += usage.outputTokens ?? 0;
      bucket.totalTokens +=
        usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
      bucket.costUsd += usage.costUsd ?? 0;
    }
  }

  const aggregates: ModelAggregate[] = [];
  for (const [model, b] of buckets) {
    const agg: ModelAggregate = {
      model,
      passed: b.passed,
      total: b.total,
      passRate: b.total === 0 ? 0 : b.passed / b.total,
      rubricCount: b.rubricCount,
      tokens: {
        input: b.input,
        output: b.output,
        total: b.totalTokens,
      },
      costUsd: b.costUsd,
      hasUsage: b.hasUsage,
      durationMs: {
        total: b.durationTotal,
        mean: b.total === 0 ? 0 : b.durationTotal / b.total,
      },
    };
    if (b.rubricCount > 0) {
      agg.meanRubricScore = b.rubricSum / b.rubricCount;
    }
    aggregates.push(agg);
  }

  // Stable order: first-seen model order from cases
  const order: string[] = [];
  for (const c of cases) {
    const key = modelKey(c.model);
    if (!order.includes(key)) order.push(key);
  }
  aggregates.sort((a, b) => order.indexOf(a.model) - order.indexOf(b.model));
  return aggregates;
}

/** True when the summary should include a comparison block. */
export function shouldIncludeComparison(options: {
  models: readonly string[];
  trials: number;
}): boolean {
  return options.models.length > 1 || options.trials > 1;
}

function pad(value: string, width: number): string {
  if (value.length >= width) return value;
  return value + " ".repeat(width - value.length);
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatNum(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return "-";
  return digits > 0 ? n.toFixed(digits) : String(Math.round(n));
}

/** Render a side-by-side comparison table (secret-redacted). */
export function formatComparisonTable(aggregates: readonly ModelAggregate[]): string {
  if (aggregates.length === 0) return "";

  const headers = [
    "Model",
    "Pass",
    "Pass%",
    "Rubric",
    "Tok in",
    "Tok out",
    "Tok Σ",
    "Cost",
    "Dur Σ",
    "Dur μ",
  ];

  const rows = aggregates.map((a) => {
    const rubric =
      a.meanRubricScore !== undefined ? formatNum(a.meanRubricScore, 1) : "-";
    const cost = a.hasUsage ? formatNum(a.costUsd, 4) : "-";
    const tokIn = a.hasUsage ? formatNum(a.tokens.input) : "-";
    const tokOut = a.hasUsage ? formatNum(a.tokens.output) : "-";
    const tokTotal = a.hasUsage ? formatNum(a.tokens.total) : "-";
    return [
      a.model,
      `${a.passed}/${a.total}`,
      formatPct(a.passRate),
      rubric,
      tokIn,
      tokOut,
      tokTotal,
      cost,
      `${formatNum(a.durationMs.total)}ms`,
      `${formatNum(a.durationMs.mean)}ms`,
    ];
  });

  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((r) => r[col]!.length))
  );

  const line = (cells: string[]) =>
    cells.map((c, i) => pad(c, widths[i]!)).join("  ");

  const out = [
    "Comparison (by model):",
    line(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map((r) => line(r)),
  ];
  return redactSecrets(out.join("\n"));
}

/** Attach comparison aggregates when multi-model or multi-trial. */
export function withComparison(
  summary: EvalSummary,
  options: { models: readonly string[]; trials: number }
): EvalSummary {
  if (!shouldIncludeComparison(options)) return summary;
  return {
    ...summary,
    comparison: aggregateByModel(summary.cases),
  };
}
