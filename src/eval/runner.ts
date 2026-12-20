/**
 * Orchestrate a single eval case: worktree → fixture → runner → graders → cleanup.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { clearConfigCache } from "../config/loader.js";
import type { HarnessConfig } from "../config/types.js";
import { redactSecrets } from "../secret-scan/redact.js";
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
    const abs = resolve(worktreePath, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
}

export async function runEvalCase(
  evalCase: EvalCase,
  suite: EvalSuiteConfigResolved,
  options: RunEvalSuiteOptions = {}
): Promise<CaseResult> {
  const timeoutMs = evalCase.timeoutMs ?? suite.defaultTimeoutMs;
  const runnerKind = evalCase.runner ?? suite.defaultRunner;
  const started = Date.now();
  const env = options.env ?? process.env;
  const judgeEnabled = isLlmJudgeEnabled(options.llmJudge?.enabled, env);

  const wt = createEvalWorktree(suite.projectRoot, suite.baseRef);
  if (!wt.ok) {
    return {
      id: evalCase.id,
      ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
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
      const mock = await runMockSession({
        cwd: worktree.path,
        prompt: evalCase.prompt,
        actions,
        timeoutMs,
      });
      artifacts = mock.artifacts;
    } else {
      if (!checkPiOnPath()) {
        return {
          id: evalCase.id,
          ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
          passed: false,
          error: "runner=pi requires the `pi` binary on PATH",
          durationMs: Date.now() - started,
          graders: [],
          artifacts: { durationMs: 0, blocks: [], checkResults: [] },
        };
      }
      const pi = await runPiSession({
        cwd: worktree.path,
        prompt: evalCase.prompt,
        timeoutMs,
      });
      artifacts = pi.artifacts;
      if (pi.code === 127) {
        return {
          id: evalCase.id,
          ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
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
      id: evalCase.id,
      ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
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
      id: evalCase.id,
      ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
      passed: false,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
      durationMs: Date.now() - started,
      graders: [],
      artifacts: { durationMs: 0, blocks: [], checkResults: [] },
    };
  } finally {
    worktree.cleanup();
  }
}

export async function runEvalSuite(
  cases: EvalCase[],
  suite: EvalSuiteConfigResolved,
  options: RunEvalSuiteOptions = {}
): Promise<EvalSummary> {
  const env = options.env ?? process.env;
  const llmJudgeEnabled = isLlmJudgeEnabled(options.llmJudge?.enabled, env);
  const results: CaseResult[] = [];
  for (const evalCase of cases) {
    results.push(await runEvalCase(evalCase, suite, options));
  }
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const summary: EvalSummary = {
    configPath: suite.configPath,
    passed,
    failed,
    total: results.length,
    cases: results,
  };
  if (llmJudgeEnabled) summary.llmJudgeEnabled = true;
  return summary;
}

export function formatHumanSummary(summary: EvalSummary): string {
  const lines: string[] = [];
  lines.push(`pi-harness eval: ${summary.passed}/${summary.total} passed`);
  if (summary.llmJudgeEnabled) {
    lines.push("  (advisory LLM judge enabled — does not affect pass/fail)");
  }
  for (const c of summary.cases) {
    const mark = c.passed ? "PASS" : "FAIL";
    const desc = c.description ? ` — ${c.description}` : "";
    lines.push(`  [${mark}] ${c.id}${desc} (${c.durationMs}ms)`);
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
  return lines.join("\n");
}
