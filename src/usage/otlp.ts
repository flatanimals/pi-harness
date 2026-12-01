/**
 * OTLP metrics export via the official OpenTelemetry SDK.
 * Lazily imported only when usage.otel.enabled — packages are optionalDependencies.
 */

import type { TurnUsageRecord } from "./types.js";
import { MetricsRegistry } from "./sinks.js";

export async function exportOtlpOfficial(
  endpoint: string,
  records: TurnUsageRecord[],
  extraToolLabels: string[]
): Promise<void> {
  let metricsApi: typeof import("@opentelemetry/sdk-metrics");
  let otlpHttp: typeof import("@opentelemetry/exporter-metrics-otlp-http");
  let resources: typeof import("@opentelemetry/resources");

  try {
    metricsApi = await import("@opentelemetry/sdk-metrics");
    otlpHttp = await import("@opentelemetry/exporter-metrics-otlp-http");
    resources = await import("@opentelemetry/resources");
  } catch {
    throw new Error(
      "OTLP export requires optionalDependencies: " +
        "@opentelemetry/sdk-metrics and @opentelemetry/exporter-metrics-otlp-http. " +
        "Install them (e.g. npm i @opentelemetry/sdk-metrics @opentelemetry/exporter-metrics-otlp-http) " +
        "or disable usage.otel.enabled."
    );
  }

  const registry = new MetricsRegistry(extraToolLabels);
  for (const r of records) registry.recordTurn(r);

  const resource = new resources.Resource({
    "service.name": "pi-harness",
  });

  const headers: Record<string, string> = {};
  const auth = process.env["OTEL_EXPORTER_OTLP_HEADERS"];
  if (auth) {
    for (const part of auth.split(",")) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        headers[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      }
    }
  }

  const exporter = new otlpHttp.OTLPMetricExporter({
    url: endpoint,
    headers,
  });

  const reader = new metricsApi.PeriodicExportingMetricReader({
    exporter,
    exportIntervalMillis: 1000,
  });

  const provider = new metricsApi.MeterProvider({
    resource,
    readers: [reader],
  });

  const meter = provider.getMeter("pi-harness");
  const tokens = meter.createCounter("pi_harness_tokens_total", {
    description: "Token counts by type",
  });
  const cost = meter.createCounter("pi_harness_cost_usd_total", {
    description: "Estimated USD cost",
  });
  const toolCalls = meter.createCounter("pi_harness_tool_calls_total", {
    description: "Tool call count",
  });
  const tokensPerCall = meter.createHistogram("pi_harness_tokens_per_tool_call", {
    description: "Tokens attributed per tool call",
  });

  for (const record of records) {
    const base = {
      model: record.model,
      provider: record.provider,
      phase: record.phase,
      outcome: "ok",
      tool: "other",
    };
    tokens.add(record.usage.input, { ...base, token_type: "input" });
    tokens.add(record.usage.output, { ...base, token_type: "output" });
    tokens.add(record.usage.cacheRead, { ...base, token_type: "cacheRead" });
    tokens.add(record.usage.cacheWrite, { ...base, token_type: "cacheWrite" });
    tokens.add(record.usage.total, { ...base, token_type: "total" });
    cost.add(record.usage.cost, base);

    for (const tool of record.tools) {
      const labels = {
        model: record.model,
        provider: record.provider,
        tool: tool.tool,
        phase: tool.phase,
        outcome: tool.outcome,
      };
      toolCalls.add(1, labels);
      tokensPerCall.record(tool.outputTokens + tool.resultInputTokens, labels);
      tokens.add(tool.outputTokens, { ...labels, token_type: "output" });
      tokens.add(tool.resultInputTokens, { ...labels, token_type: "input" });
      cost.add(tool.costUsd, labels);
    }
  }

  await provider.forceFlush();
  await provider.shutdown();
}
