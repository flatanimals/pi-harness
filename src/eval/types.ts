/**
 * Types for `.pi/evals.json` suite config and tracked eval cases.
 * Mirror `schemas/evals.schema.json`.
 */

import type { HarnessConfig } from "../config/types.js";

export type EvalRunnerKind = "mock" | "pi";

export type EvalGraderType = "command" | "file" | "gitDiff" | "harnessLog";

/** One weighted criterion; match by graderIndex and/or graderType. */
export interface RubricCriterion {
  /** Optional id for human/JSON breakdown. */
  id?: string;
  /** 0-based index into the case graders array. */
  graderIndex?: number;
  /** Apply weight to graders of this type lacking an explicit index weight. */
  graderType?: EvalGraderType;
  /** Positive weight. */
  weight: number;
}

/**
 * Offline weighted rubric.
 * Score is 0–100 = (sum of passed weights / sum of weights) × 100.
 */
export interface EvalRubric {
  /**
   * Minimum score (0–100) required to pass.
   * Default: 100 (equal weights ⇒ all graders must pass).
   */
  passThreshold?: number;
  /** Optional per-grader / per-type weights; unlisted graders get weight 1. */
  criteria?: RubricCriterion[];
}

export interface EvalSuiteConfig {
  $schema?: string;
  /** Directory of JSON/JSONL case files relative to project root. Default: evals/cases */
  casesDir?: string;
  /** Git ref for detached worktrees. Default: HEAD */
  baseRef?: string;
  /** Default per-case timeout in ms. Default: 120000 */
  defaultTimeoutMs?: number;
  /** Default runner when a case omits runner. Default: mock */
  defaultRunner?: EvalRunnerKind;
  /** Default rubric for cases that omit rubric (case fields override). */
  defaultRubric?: EvalRubric;
  /** Optional suite-level models for head-to-head benchmarking. */
  models?: string[];
  /** Max parallel (case, model, trial) runs. Default: 1. */
  concurrency?: number;
  /** Repeat each (case, model) pair this many times. Default: 1. */
  trials?: number;
}

export interface EvalSuiteConfigResolved {
  casesDir: string;
  baseRef: string;
  defaultTimeoutMs: number;
  defaultRunner: EvalRunnerKind;
  defaultRubric?: EvalRubric;
  /** Suite-level models (empty ⇒ single run without an explicit model). */
  models: string[];
  /** Max parallel (case, model, trial) runs. */
  concurrency: number;
  /** Trials per (case, model). */
  trials: number;
  /** Absolute path to the suite config file. */
  configPath: string;
  /** Project root (dirname of config's parent when config is `.pi/evals.json`). */
  projectRoot: string;
}

/** Partial harness.json overlay; security gates cannot be disabled via this. */
export type EvalHarnessOverrides = Omit<HarnessConfig, "$schema">;

export interface EvalFixture {
  /** Relative path -> file contents written before the run. */
  files?: Record<string, string>;
}

export interface MockWriteAction {
  type: "write";
  path: string;
  content: string;
}

export interface MockEditAction {
  type: "edit";
  path: string;
  oldText: string;
  newText: string;
}

export interface MockBashAction {
  type: "bash";
  command: string;
}

export type MockAction = MockWriteAction | MockEditAction | MockBashAction;

export interface CommandGrader {
  type: "command";
  command: string;
  exitCode?: number;
  stdoutContains?: string;
  stdoutRegex?: string;
  stderrContains?: string;
  stderrRegex?: string;
  timeoutMs?: number;
}

export interface FileGrader {
  type: "file";
  path: string;
  exists?: boolean;
  contains?: string;
  notContains?: string;
  equals?: string;
  regex?: string;
}

export interface GitDiffGrader {
  type: "gitDiff";
  contains?: string;
  notContains?: string;
  regex?: string;
  path?: string;
  staged?: boolean;
}

export interface HarnessLogGrader {
  type: "harnessLog";
  source?: "run-log" | "usage-meter" | "either";
  blocksContainSource?: "protected-paths" | "secret-scan";
  checkPassed?: "test" | "lint" | "typecheck" | "eval";
  checkFailed?: "test" | "lint" | "typecheck" | "eval";
  contains?: string;
  regex?: string;
}

export type EvalGrader = CommandGrader | FileGrader | GitDiffGrader | HarnessLogGrader;

export interface EvalCase {
  id: string;
  description?: string;
  tags?: string[];
  prompt: string;
  fixture?: EvalFixture;
  harnessOverrides?: EvalHarnessOverrides;
  timeoutMs?: number;
  runner?: EvalRunnerKind;
  /** Scripted actions for runner=mock. */
  actions?: MockAction[];
  graders: EvalGrader[];
  /** Optional case-level weighted rubric (overrides suite defaultRubric). */
  rubric?: EvalRubric;
}

export interface GraderResult {
  graderType: EvalGrader["type"];
  passed: boolean;
  reason: string;
}

/** Per-criterion contribution in a weighted rubric breakdown (score scale 0–100). */
export interface RubricCriterionResult {
  id?: string;
  graderIndex: number;
  graderType: EvalGraderType;
  weight: number;
  passed: boolean;
  /** Points contributed toward the 0–100 score (0 if failed). */
  contribution: number;
}

/**
 * Deterministic offline weighted score.
 * `score` is normalized to 0–100.
 */
export interface RubricScore {
  /** Weighted score in [0, 100]. */
  score: number;
  /** Always 100 (documents the normalized scale). */
  maxScore: 100;
  passThreshold: number;
  passed: boolean;
  totalWeight: number;
  earnedWeight: number;
  criteria: RubricCriterionResult[];
}

/** Opt-in advisory LLM judge result; never affects exit codes. */
export interface LlmJudgeAdvisory {
  enabled: true;
  /** Advisory score 0–100 when the judge returned a parseable response. */
  score?: number;
  /** Secret-redacted rationale. */
  rationale?: string;
  model?: string;
  /** Secret-redacted error when the judge failed (timeout, malformed, transport). */
  error?: string;
  durationMs?: number;
}

export interface CaseRunArtifacts {
  runId?: string;
  sessionId?: string;
  durationMs: number;
  blocks: Array<{ source: string; tool: string; target: string; reason: string }>;
  checkResults: Array<{ component: string; checkType: string; success: boolean }>;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
  };
  runLogText?: string;
  usageLogText?: string;
}

export interface CaseResult {
  id: string;
  description?: string;
  /** Model used for this run when multi-model benchmarking is enabled. */
  model?: string;
  /** 1-based trial index when trials > 1. */
  trial?: number;
  passed: boolean;
  skipped?: boolean;
  error?: string;
  durationMs: number;
  graders: GraderResult[];
  /** Present whenever graders ran; offline weighted score (0–100). */
  rubric?: RubricScore;
  /** Present only when the advisory LLM judge was opted in. */
  llmJudge?: LlmJudgeAdvisory;
  artifacts: CaseRunArtifacts;
}

/** Per-model aggregate metrics for multi-model / multi-trial benchmarking. */
export interface ModelAggregate {
  model: string;
  /** Runs that passed grading. */
  passed: number;
  /** Total runs for this model. */
  total: number;
  /** Pass rate in [0, 1]. */
  passRate: number;
  /** Mean weighted rubric score when any run reported a rubric. */
  meanRubricScore?: number;
  /** Runs that contributed a rubric score. */
  rubricCount: number;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  /** Sum of reported costUsd across runs (0 when none reported). */
  costUsd: number;
  /** Whether any run reported usage/cost. */
  hasUsage: boolean;
  durationMs: {
    total: number;
    mean: number;
  };
}

export interface EvalSummary {
  configPath: string;
  passed: number;
  failed: number;
  total: number;
  /** Whether the advisory LLM judge was requested for this suite run. */
  llmJudgeEnabled?: boolean;
  /** Models selected for this suite run (empty when none specified). */
  models?: string[];
  /** Concurrency used for this suite run. */
  concurrency?: number;
  /** Trials per (case, model) for this suite run. */
  trials?: number;
  /**
   * Per-model aggregates when comparing multiple models and/or trials.
   * Omitted for classic single-model, single-trial runs (backward compatible).
   */
  comparison?: ModelAggregate[];
  cases: CaseResult[];
}

/** CLI exit codes for `pi-harness eval`. */
export const EVAL_EXIT = {
  allPassed: 0,
  gradingFailed: 1,
  setupError: 2,
} as const;
