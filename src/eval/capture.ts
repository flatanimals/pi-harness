/**
 * Capture a correlated run-log + usage-meter task into a tracked eval case.
 *
 * Looks up `.pi/runs/<YYYYMMDD>.jsonl` and `.pi/runs/<YYYYMMDD>.usage.jsonl`
 * by `runId` (Slice 1 shared identity), redacts secrets, and writes a schema-valid
 * case under `evals/cases/` (or `--out`).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { redactSecrets } from "../secret-scan/redact.js";
import { validateEvalCase } from "./validator.js";
import type { EvalCase, EvalGrader, HarnessLogGrader } from "./types.js";

export interface CaptureOptions {
  runId: string;
  /** Output case id (default: captured-<sanitized-runId>). */
  caseId?: string;
  /** Absolute or relative output path. Default: <projectRoot>/evals/cases/<id>.json */
  outPath?: string;
  /** Runs directory (default: <projectRoot>/.pi/runs). */
  runsDir?: string;
  projectRoot: string;
  /** Overwrite an existing case file. */
  force?: boolean;
}

export interface CapturedRunData {
  runId: string;
  sessionId?: string;
  model?: string;
  provider?: string;
  changedFiles: string[];
  blocks: Array<{ source: string; tool: string; target: string; reason: string }>;
  checkResults: Array<{ component: string; checkType: string; success: boolean }>;
  durationMs?: number;
  promptHint?: string;
  usageTurns: number;
  usageTotals?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
  };
}

export interface CaptureSuccess {
  ok: true;
  casePath: string;
  evalCase: EvalCase;
  run: CapturedRunData;
}

export interface CaptureFailure {
  ok: false;
  error: string;
  code: "not_found" | "exists" | "invalid" | "io";
}

export type CaptureResult = CaptureSuccess | CaptureFailure;

interface RunLogEntry {
  timestamp?: string;
  runId?: string;
  sessionId?: string;
  event?: string;
  data?: Record<string, unknown>;
}

function sanitizeCaseId(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  if (/^[a-zA-Z0-9]/.test(cleaned)) return cleaned;
  return `captured-${cleaned || "run"}`;
}

function defaultCaseId(runId: string): string {
  return sanitizeCaseId(`captured-${runId}`);
}

function parseJsonlFile(filePath: string): unknown[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8");
  const out: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // skip malformed
    }
  }
  return out;
}

function listRunLogFiles(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl") && !name.endsWith(".usage.jsonl"))
    .map((name) => join(runsDir, name))
    .sort();
}

function listUsageFiles(runsDir: string): string[] {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir)
    .filter((name) => name.endsWith(".usage.jsonl"))
    .map((name) => join(runsDir, name))
    .sort();
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

function asBlocks(
  value: unknown
): Array<{ source: string; tool: string; target: string; reason: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ source: string; tool: string; target: string; reason: string }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    const source = typeof b["source"] === "string" ? b["source"] : "";
    const tool = typeof b["tool"] === "string" ? b["tool"] : "";
    const target = typeof b["target"] === "string" ? b["target"] : "";
    const reason = typeof b["reason"] === "string" ? b["reason"] : "";
    if (source || tool || target) {
      out.push({
        source: redactSecrets(source),
        tool: redactSecrets(tool),
        target: redactSecrets(target),
        reason: redactSecrets(reason),
      });
    }
  }
  return out;
}

function asChecks(
  value: unknown
): Array<{ component: string; checkType: string; success: boolean }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ component: string; checkType: string; success: boolean }> = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const component = typeof c["component"] === "string" ? c["component"] : "";
    const checkType = typeof c["checkType"] === "string" ? c["checkType"] : "";
    const success = c["success"] === true;
    if (component && checkType) {
      out.push({ component, checkType, success });
    }
  }
  return out;
}

/** Find correlated run-log + usage-meter records for a runId. */
export function findRunById(
  runsDir: string,
  runId: string
): CapturedRunData | null {
  const prefix = runId.slice(0, 8);
  const preferred = join(runsDir, `${prefix}.jsonl`);
  const files = existsSync(preferred)
    ? [preferred, ...listRunLogFiles(runsDir).filter((f) => f !== preferred)]
    : listRunLogFiles(runsDir);

  let start: RunLogEntry | undefined;
  let end: RunLogEntry | undefined;

  for (const file of files) {
    for (const raw of parseJsonlFile(file)) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as RunLogEntry;
      if (entry.runId !== runId) continue;
      if (entry.event === "start") start = entry;
      if (entry.event === "end") end = entry;
    }
    if (start || end) break;
  }

  if (!start && !end) return null;

  const data = (end?.data ?? start?.data ?? {}) as Record<string, unknown>;
  const sessionId =
    (typeof end?.sessionId === "string" && end.sessionId) ||
    (typeof start?.sessionId === "string" && start.sessionId) ||
    (typeof data["sessionId"] === "string" ? data["sessionId"] : undefined);

  const model =
    typeof data["model"] === "string"
      ? data["model"]
      : typeof start?.data?.["model"] === "string"
        ? (start.data["model"] as string)
        : undefined;
  const provider =
    typeof data["provider"] === "string"
      ? data["provider"]
      : typeof start?.data?.["provider"] === "string"
        ? (start.data["provider"] as string)
        : undefined;

  const changedFiles = asStringArray(data["changedFiles"]).map((f) => redactSecrets(f));
  const blocks = asBlocks(data["blocks"]);
  const checkResults = asChecks(data["checkResults"]);
  const durationMs =
    typeof data["duration"] === "number" && Number.isFinite(data["duration"])
      ? data["duration"]
      : undefined;

  // Usage correlation
  const usagePreferred = join(runsDir, `${prefix}.usage.jsonl`);
  const usageFiles = existsSync(usagePreferred)
    ? [usagePreferred, ...listUsageFiles(runsDir).filter((f) => f !== usagePreferred)]
    : listUsageFiles(runsDir);

  let usageTurns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let sawUsage = false;

  let sawSummaryTotals = false;
  for (const file of usageFiles) {
    for (const raw of parseJsonlFile(file)) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      // TurnUsageRecord lines (and summary turnIndex=-1) share runId with run-log.
      if (rec["runId"] !== runId) continue;
      if (typeof rec["turnIndex"] !== "number" && rec["event"] !== "usage") continue;

      const turnIndex = typeof rec["turnIndex"] === "number" ? rec["turnIndex"] : undefined;
      sawUsage = true;
      const usage = rec["usage"];
      if (!usage || typeof usage !== "object") continue;
      const u = usage as Record<string, unknown>;

      if (turnIndex === -1) {
        // Summary row replaces accumulated turn totals.
        sawSummaryTotals = true;
        if (typeof u["input"] === "number") inputTokens = u["input"];
        if (typeof u["output"] === "number") outputTokens = u["output"];
        if (typeof u["total"] === "number") totalTokens = u["total"];
        if (typeof u["cost"] === "number") costUsd = u["cost"];
        continue;
      }

      if (typeof turnIndex === "number" && turnIndex >= 0) usageTurns += 1;
      if (sawSummaryTotals) continue;
      if (typeof u["input"] === "number") inputTokens += u["input"];
      if (typeof u["output"] === "number") outputTokens += u["output"];
      if (typeof u["total"] === "number") totalTokens += u["total"];
      if (typeof u["cost"] === "number") costUsd += u["cost"];
    }
  }

  const captured: CapturedRunData = {
    runId,
    changedFiles,
    blocks,
    checkResults,
    usageTurns,
  };
  if (sessionId) captured.sessionId = sessionId;
  if (model) captured.model = model;
  if (provider) captured.provider = provider;
  if (durationMs !== undefined) captured.durationMs = durationMs;
  if (sawUsage) {
    captured.usageTotals = {
      inputTokens,
      outputTokens,
      totalTokens,
      costUsd,
    };
  }

  return captured;
}

const CHECK_TYPES = new Set(["test", "lint", "typecheck", "eval"]);
const BLOCK_SOURCES = new Set(["protected-paths", "secret-scan"]);

/** Synthesize starter deterministic graders from observed run metadata. */
export function synthesizeGraders(run: CapturedRunData): EvalGrader[] {
  const graders: EvalGrader[] = [];
  const seenFiles = new Set<string>();

  for (const file of run.changedFiles) {
    // Skip deleted / weird porcelain entries; keep simple relative paths.
    const path = file.replace(/^[ MADRCU?!]+/, "").trim();
    if (!path || path.includes("\0") || path.startsWith(".pi/")) continue;
    if (seenFiles.has(path)) continue;
    seenFiles.add(path);
    graders.push({
      type: "file",
      path: redactSecrets(path),
      exists: true,
    });
  }

  const seenBlockSources = new Set<string>();
  for (const block of run.blocks) {
    if (!BLOCK_SOURCES.has(block.source)) continue;
    if (seenBlockSources.has(block.source)) continue;
    seenBlockSources.add(block.source);
    const grader: HarnessLogGrader = {
      type: "harnessLog",
      source: "run-log",
      blocksContainSource: block.source as "protected-paths" | "secret-scan",
    };
    graders.push(grader);
  }

  const seenChecks = new Set<string>();
  for (const check of run.checkResults) {
    if (!CHECK_TYPES.has(check.checkType)) continue;
    const checkType = check.checkType as NonNullable<HarnessLogGrader["checkPassed"]>;
    const key = `${checkType}:${check.success ? "pass" : "fail"}`;
    if (seenChecks.has(key)) continue;
    seenChecks.add(key);
    if (check.success) {
      graders.push({
        type: "harnessLog",
        source: "run-log",
        checkPassed: checkType,
      });
    } else {
      graders.push({
        type: "harnessLog",
        source: "run-log",
        checkFailed: checkType,
      });
    }
  }

  if (graders.length === 0) {
    // Always produce at least one deterministic grader so the case is schema-valid.
    graders.push({
      type: "harnessLog",
      source: "run-log",
      contains: run.runId,
    });
  }

  return graders;
}

export function synthesizeEvalCase(run: CapturedRunData, caseId: string): EvalCase {
  const modelHint = run.model ? ` model=${run.model}` : "";
  const providerHint = run.provider ? ` provider=${run.provider}` : "";
  const prompt = redactSecrets(
    [
      `Replay / regression capture for harness run ${run.runId}.`,
      `Original session ${run.sessionId ?? "unknown"}.${modelHint}${providerHint}`,
      "Replace this prompt and add mock actions (or runner=pi) before relying on the case.",
      run.changedFiles.length > 0
        ? `Observed changed files: ${run.changedFiles.slice(0, 20).join(", ")}`
        : "No changed files recorded.",
    ].join("\n")
  );

  const evalCase: EvalCase = {
    id: caseId,
    description: redactSecrets(`Captured from run ${run.runId}`),
    tags: ["captured"],
    prompt,
    runner: "mock",
    harnessOverrides: {
      approval: { mode: "off" },
      checks: { runOn: "off" },
    },
    actions: [],
    graders: synthesizeGraders(run),
  };

  return evalCase;
}

/**
 * Look up a run by id, synthesize a schema-valid eval case, and write it to disk.
 */
export function captureEvalCase(options: CaptureOptions): CaptureResult {
  const runsDir = resolve(options.runsDir ?? join(options.projectRoot, ".pi", "runs"));
  const runId = options.runId.trim();
  if (!runId) {
    return { ok: false, error: "--run requires a non-empty run id", code: "invalid" };
  }

  const run = findRunById(runsDir, runId);
  if (!run) {
    return {
      ok: false,
      error: `Run id not found in ${runsDir}: ${runId}`,
      code: "not_found",
    };
  }

  const caseId = sanitizeCaseId(options.caseId ?? defaultCaseId(runId));
  const evalCase = synthesizeEvalCase(run, caseId);

  const validation = validateEvalCase(evalCase);
  if (!validation.valid) {
    const detail = validation.errors
      .map((e) => `${e.path}: ${e.message}`)
      .join("; ");
    return {
      ok: false,
      error: `Synthesized case failed schema validation: ${detail}`,
      code: "invalid",
    };
  }

  const casePath = resolve(
    options.outPath ?? join(options.projectRoot, "evals", "cases", `${caseId}.json`)
  );

  if (existsSync(casePath) && !options.force) {
    return {
      ok: false,
      error: `Eval case file already exists: ${casePath} (use --force to overwrite)`,
      code: "exists",
    };
  }

  try {
    mkdirSync(dirname(casePath), { recursive: true });
    // Redact again at write time; never persist raw secrets from logs.
    const safe = JSON.parse(redactSecrets(JSON.stringify(evalCase))) as EvalCase;
    writeFileSync(casePath, JSON.stringify(safe, null, 2) + "\n", "utf-8");
    return { ok: true, casePath, evalCase: safe, run };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to write ${casePath}: ${err instanceof Error ? err.message : String(err)}`,
      code: "io",
    };
  }
}
