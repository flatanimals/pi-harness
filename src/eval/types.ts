/**
 * Types for `.pi/evals.json` suite config and tracked eval cases.
 * Mirror `schemas/evals.schema.json`.
 */

import type { HarnessConfig } from "../config/types.js";

export type EvalRunnerKind = "mock" | "pi";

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
}

export interface EvalSuiteConfigResolved {
  casesDir: string;
  baseRef: string;
  defaultTimeoutMs: number;
  defaultRunner: EvalRunnerKind;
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
}

export interface GraderResult {
  graderType: EvalGrader["type"];
  passed: boolean;
  reason: string;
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
  passed: boolean;
  skipped?: boolean;
  error?: string;
  durationMs: number;
  graders: GraderResult[];
  artifacts: CaseRunArtifacts;
}

export interface EvalSummary {
  configPath: string;
  passed: number;
  failed: number;
  total: number;
  cases: CaseResult[];
}

/** CLI exit codes for `pi-harness eval`. */
export const EVAL_EXIT = {
  allPassed: 0,
  gradingFailed: 1,
  setupError: 2,
} as const;
