/**
 * Orchestrate eval cases: worktree → fixture → runner → graders → cleanup.
 * Supports multi-model / multi-trial benchmarking with bounded concurrency.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isPathInsideRoot } from "../utils/path-matcher.js";
import { clearConfigCache } from "../config/loader.js";
import type { HarnessConfig } from "../config/types.js";
import { runWithIsolatedTaskIdentity } from "../extensions/lifecycle.js";
import { redactSecrets } from "../secret-scan/redact.js";
import { formatComparisonTable, withComparison } from "./compare.js";
import { gradeAll } from "./graders/index.js";
import {
  formatLlmJudgeLine,
  isLlmJudgeEnabled,
  runLlmJudge,
  type LlmJudgeOptions,
} from "./llm-judge.js";
import { runMockSession } from "./mock-session.js";
import { checkPiOnPath, runPiSession } from "./pi-runner.js";
import { formatRubricLine, resolveRubric, scoreRubric } from "./rubric.js";
import { expandBenchmarkMatrix, runBounded } from "./scheduler.js";
import { applySecureHarnessOverrides } from "./security.js";
import type {
  CaseResult,
  EvalCase,
  EvalSuiteConfigResolved,
  EvalSummary,
} from "./types.js";
import { createEvalWorktree } from "./worktree.js";

export interface RunEvalSuiteOptions {
  /** Opt-in advisory LLM judge (CLI flag and/or env). */
  llmJudge?: LlmJudgeOptions;
  /** Env for judge opt-in / config (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Models to run head-to-head (empty ⇒ single run without explicit model). */
  models?: string[];
  /** Max parallel (case, model, trial) runs. Default from suite or 1. */
  concurrency?: number;
  /** Trials per (case, model). Default from suite or 1. */
  trials?: number;
}

function loadBaseHarness(projectRoot: string): HarnessConfig {
  const candidates = [
    join(projectRoot, ".pi", "harness.json"),
    join(projectRoot, "harness.json"),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      return JSON.parse(readFileSync(path, "utf-8")) as HarnessConfig;
    } catch {
      // fall through to empty base
    }
  }
  return {};
}

function writeHarnessConfig(worktreePath: string, config: HarnessConfig): void {
  const dir = join(worktreePath, ".pi");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "harness.json"), JSON.stringify(config, null, 2) + "\n");
  clearConfigCache();
}

function applyFixtureFiles(worktreePath: string, files: Record<string, string> | undefined): void {
  if (!files) return;
  for (const [rel, content] of Object.entries(files)) {
    if (!rel || isAbsolute(rel) || !isPathInsideRoot(rel, worktreePath, worktreePath)) {
      throw new Error(`eval fixture path escapes the worktree: ${rel}`);
    }
    const abs = resolve(worktreePath, rel);
    if (!isPathInsideRoot(abs, worktreePath, worktreePath)) {
      throw new Error(`eval fixture path escapes the worktree: ${rel}`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
}

export interface RunEvalCaseOptions extends RunEvalSuiteOptions {
  /** Model for this specific run. */
  model?: string;
  /** 1-based trial index. */
  trial?: number;
}

export async function runEvalCase(
  evalCase: EvalCase,
  suite: EvalSuiteConfigResolved,
  options: RunEvalCaseOptions = {}
): Promise<CaseResult> {
  const timeoutMs = evalCase.timeoutMs ?? suite.defaultTimeoutMs;
  const runnerKind = evalCase.runner ?? suite.defaultRunner;
  const started = Date.now();
  const env = options.env ?? process.env;
  const judgeEnabled = isLlmJudgeEnabled(options.llmJudge?.enabled, env);
  const model = options.model;
  const trial = options.trial;

  const baseMeta = {
    id: evalCase.id,
    ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(trial !== undefined ? { trial } : {}),
  };

  return runWithIsolatedTaskIdentity(async () => {
    const wt = createEvalWorktree(suite.projectRoot, suite.baseRef);
    if (!wt.ok) {
      return {
        ...baseMeta,
        passed: false,
        error: wt.error,
        durationMs: Date.now() - started,
        graders: [],
        artifacts: { durationMs: 0, blocks: [], checkResults: [] },
      };
    }

    const { worktree } = wt;

    try {
      const base = loadBaseHarness(suite.projectRoot);
      const secured = applySecureHarnessOverrides(base, evalCase.harnessOverrides);
      // Prefer builtin scanner in isolated worktrees (no host gitleaks dependency).
      if (secured.secretScan) {
        secured.secretScan = { ...secured.secretScan, scanner: "builtin" };
      }
      writeHarnessConfig(worktree.path, secured);
      applyFixtureFiles(worktree.path, evalCase.fixture?.files);

      let artifacts = {
        durationMs: 0,
        blocks: [] as CaseResult["artifacts"]["blocks"],
        checkResults: [] as CaseResult["artifacts"]["checkResults"],
      } satisfies CaseResult["artifacts"];

      if (runnerKind === "mock") {
        const actions = evalCase.actions ?? [];
        const mockOpts: Parameters<typeof runMockSession>[0] = {
          cwd: worktree.path,
          prompt: evalCase.prompt,
          actions,
          timeoutMs,
        };
        if (model !== undefined) mockOpts.model = model;
        const mock = await runMockSession(mockOpts);
        artifacts = mock.artifacts;
      } else {
        if (!checkPiOnPath()) {
          return {
            ...baseMeta,
            passed: false,
            error: "runner=pi requires the `pi` binary on PATH",
            durationMs: Date.now() - started,
            graders: [],
            artifacts: { durationMs: 0, blocks: [], checkResults: [] },
          };
        }
        const piOpts: Parameters<typeof runPiSession>[0] = {
          cwd: worktree.path,
          prompt: evalCase.prompt,
          timeoutMs,
        };
        if (model !== undefined) piOpts.model = model;
        const pi = await runPiSession(piOpts);
        artifacts = pi.artifacts;
        if (pi.code === 127) {
          return {
            ...baseMeta,
            passed: false,
            error: redactSecrets(`pi runner failed to start: ${pi.stderr}`),
            durationMs: Date.now() - started,
            graders: [],
            artifacts,
          };
        }
      }

      const graderResults = await gradeAll(evalCase.graders, {
        cwd: worktree.path,
        artifacts,
      });

      const rubricConfig = resolveRubric(evalCase.rubric, suite.defaultRubric);
      const rubric = scoreRubric(evalCase.graders, graderResults, rubricConfig);

      const caseResult: CaseResult = {
        ...baseMeta,
        // Deterministic pass/fail comes only from the offline rubric (never the LLM judge).
        passed: rubric.passed,
        durationMs: Date.now() - started,
        graders: graderResults,
        rubric,
        artifacts,
      };

      if (judgeEnabled) {
        const judgeOpts: LlmJudgeOptions = {
          ...(options.llmJudge ?? {}),
          enabled: true,
        };
        caseResult.llmJudge = await runLlmJudge(
          { evalCase, caseResult, rubric },
          judgeOpts,
          env
        );
      }

      return caseResult;
    } catch (err) {
      return {
        ...baseMeta,
        passed: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
        durationMs: Date.now() - started,
        graders: [],
        artifacts: { durationMs: 0, blocks: [], checkResults: [] },
      };
    } finally {
      worktree.cleanup();
    }
  });
}

export async function runEvalSuite(
  cases: EvalCase[],
  suite: EvalSuiteConfigResolved,
  options: RunEvalSuiteOptions = {}
): Promise<EvalSummary> {
  const env = options.env ?? process.env;
  const llmJudgeEnabled = isLlmJudgeEnabled(options.llmJudge?.enabled, env);
  const models = options.models ?? suite.models;
  const concurrency = options.concurrency ?? suite.concurrency;
  const trials = options.trials ?? suite.trials;

  const work = expandBenchmarkMatrix({ cases, models, trials });
  const includeTrial = trials > 1;
  const includeModel = models.length > 0;

  const results = await runBounded(work, concurrency, async (item) => {
    const caseOpts: RunEvalCaseOptions = {
      ...options,
      env,
    };
    if (includeModel && item.model !== undefined) caseOpts.model = item.model;
    if (includeTrial) caseOpts.trial = item.trial;
    return runEvalCase(item.case, suite, caseOpts);
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  let summary: EvalSummary = {
    configPath: suite.configPath,
    passed,
    failed,
    total: results.length,
    cases: results,
  };
  if (llmJudgeEnabled) summary.llmJudgeEnabled = true;
  if (models.length > 0) summary.models = [...models];
  if (concurrency !== 1 || suite.concurrency !== 1) summary.concurrency = concurrency;
  if (trials !== 1 || suite.trials !== 1) summary.trials = trials;

  // Always record concurrency/trials when benchmarking flags are active
  if (models.length > 1 || trials > 1) {
    summary.concurrency = concurrency;
    summary.trials = trials;
  }

  summary = withComparison(summary, { models, trials });
  return summary;
}

export function formatHumanSummary(summary: EvalSummary): string {
  const lines: string[] = [];
  lines.push(`pi-harness eval: ${summary.passed}/${summary.total} passed`);
  if (summary.llmJudgeEnabled) {
    lines.push("  (advisory LLM judge enabled — does not affect pass/fail)");
  }
  if (summary.models && summary.models.length > 0) {
    lines.push(`  models: ${summary.models.join(", ")}`);
  }
  if (summary.trials !== undefined && summary.trials > 1) {
    lines.push(`  trials: ${summary.trials}`);
  }
  if (summary.concurrency !== undefined && summary.concurrency > 1) {
    lines.push(`  concurrency: ${summary.concurrency}`);
  }

  for (const c of summary.cases) {
    const mark = c.passed ? "PASS" : "FAIL";
    const desc = c.description ? ` — ${c.description}` : "";
    const model = c.model ? ` model=${c.model}` : "";
    const trial = c.trial !== undefined ? ` trial=${c.trial}` : "";
    lines.push(`  [${mark}] ${c.id}${desc}${model}${trial} (${c.durationMs}ms)`);
    if (c.error) {
      lines.push(`         error: ${redactSecrets(c.error)}`);
    }
    if (c.rubric) {
      lines.push(`         ${formatRubricLine(c.rubric)}`);
      for (const criterion of c.rubric.criteria) {
        const cMark = criterion.passed ? "ok" : "miss";
        const id = criterion.id ? ` ${criterion.id}` : "";
        lines.push(
          `           [${cMark}] #${criterion.graderIndex} ${criterion.graderType}${id} weight=${criterion.weight} → ${criterion.contribution}`
        );
      }
    }
    for (const g of c.graders) {
      if (!g.passed) {
        lines.push(`         grader(${g.graderType}): ${redactSecrets(g.reason)}`);
      }
    }
    if (c.llmJudge) {
      lines.push(`         ${formatLlmJudgeLine(c.llmJudge)}`);
    }
  }

  if (summary.comparison && summary.comparison.length > 0) {
    lines.push("");
    lines.push(formatComparisonTable(summary.comparison));
  }

  return lines.join("\n");
}
