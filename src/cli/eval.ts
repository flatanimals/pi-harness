#!/usr/bin/env node
/**
 * pi-harness eval — run tracked eval cases in isolated git worktrees.
 *
 * Usage:
 *   pi-harness eval [--list] [--case <id>] [--json] [--config <path>] [--llm-judge]
 *                   [--models m1,m2 | --model m] [--concurrency n] [--trials n]
 *   pi-harness eval capture --run <id> [--id <case-id>] [--out <path>] [--runs-dir <dir>] [--json] [--force]
 *
 * Exit codes:
 *   0  all selected cases passed (or capture succeeded)
 *   1  one or more cases failed grading
 *   2  invalid config/schema/unknown case id/runtime setup error / capture failure
 */

import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { captureEvalCase } from "../eval/capture.js";
import {
  defaultEvalConfigPath,
  loadEvalSuite,
  parseCaseIdArgs,
  parseModelArgs,
  resolveBenchmarkOptions,
  selectCases,
} from "../eval/loader.js";
import { isLlmJudgeEnabled } from "../eval/llm-judge.js";
import { formatHumanSummary, runEvalSuite } from "../eval/runner.js";
import { EVAL_EXIT } from "../eval/types.js";
import { redactSecrets } from "../secret-scan/redact.js";

export interface EvalCliOptions {
  list: boolean;
  json: boolean;
  config: string;
  caseIds: string[];
  help: boolean;
  llmJudge: boolean;
  /** Explicit CLI models (undefined ⇒ use suite defaults). */
  models?: string[];
  /** Explicit CLI concurrency (undefined ⇒ use suite default). */
  concurrency?: number;
  /** Explicit CLI trials (undefined ⇒ use suite default). */
  trials?: number;
}

export interface CaptureCliOptions {
  runId: string;
  caseId?: string;
  outPath?: string;
  runsDir?: string;
  json: boolean;
  force: boolean;
  help: boolean;
  config: string;
}

export type ParsedEvalCli =
  | { mode: "run"; options: EvalCliOptions }
  | { mode: "capture"; options: CaptureCliOptions };

function parsePositiveInt(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} must be a positive integer (got ${raw})`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer (got ${raw})`);
  }
  return n;
}

export function parseEvalArgs(args: string[]): ParsedEvalCli {
  if (args[0] === "capture") {
    return { mode: "capture", options: parseCaptureArgs(args.slice(1)) };
  }
  return { mode: "run", options: parseRunArgs(args) };
}

function parseRunArgs(args: string[]): EvalCliOptions {
  const options: EvalCliOptions = {
    list: false,
    json: false,
    config: defaultEvalConfigPath(),
    caseIds: [],
    help: false,
    llmJudge: false,
  };

  const caseValues: string[] = [];
  const modelValues: string[] = [];
  let modelsProvided = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--llm-judge") options.llmJudge = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--config") {
      const value = args[++i];
      if (!value) throw new Error("--config requires a path");
      options.config = resolve(value);
    } else if (arg.startsWith("--config=")) {
      options.config = resolve(arg.slice("--config=".length));
    } else if (arg === "--case") {
      const value = args[++i];
      if (!value) throw new Error("--case requires an id");
      caseValues.push(value);
    } else if (arg.startsWith("--case=")) {
      caseValues.push(arg.slice("--case=".length));
    } else if (arg === "--models" || arg === "--model") {
      const value = args[++i];
      if (!value) throw new Error(`${arg} requires a model id`);
      modelsProvided = true;
      modelValues.push(value);
    } else if (arg.startsWith("--models=")) {
      modelsProvided = true;
      modelValues.push(arg.slice("--models=".length));
    } else if (arg.startsWith("--model=")) {
      modelsProvided = true;
      modelValues.push(arg.slice("--model=".length));
    } else if (arg === "--concurrency") {
      const value = args[++i];
      if (!value) throw new Error("--concurrency requires a positive integer");
      options.concurrency = parsePositiveInt("--concurrency", value);
    } else if (arg.startsWith("--concurrency=")) {
      options.concurrency = parsePositiveInt(
        "--concurrency",
        arg.slice("--concurrency=".length)
      );
    } else if (arg === "--trials") {
      const value = args[++i];
      if (!value) throw new Error("--trials requires a positive integer");
      options.trials = parsePositiveInt("--trials", value);
    } else if (arg.startsWith("--trials=")) {
      options.trials = parsePositiveInt("--trials", arg.slice("--trials=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.caseIds = parseCaseIdArgs(caseValues);
  if (modelsProvided) {
    options.models = parseModelArgs(modelValues);
    if (options.models.length === 0) {
      throw new Error("--models / --model requires at least one non-empty model id");
    }
  }
  return options;
}

export function parseCaptureArgs(args: string[]): CaptureCliOptions {
  const options: CaptureCliOptions = {
    runId: "",
    json: false,
    force: false,
    help: false,
    config: defaultEvalConfigPath(),
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") options.json = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--run") {
      const value = args[++i];
      if (!value) throw new Error("--run requires a run id");
      options.runId = value;
    } else if (arg.startsWith("--run=")) {
      options.runId = arg.slice("--run=".length);
    } else if (arg === "--id") {
      const value = args[++i];
      if (!value) throw new Error("--id requires a case id");
      options.caseId = value;
    } else if (arg.startsWith("--id=")) {
      options.caseId = arg.slice("--id=".length);
    } else if (arg === "--out") {
      const value = args[++i];
      if (!value) throw new Error("--out requires a path");
      options.outPath = resolve(value);
    } else if (arg.startsWith("--out=")) {
      options.outPath = resolve(arg.slice("--out=".length));
    } else if (arg === "--runs-dir") {
      const value = args[++i];
      if (!value) throw new Error("--runs-dir requires a path");
      options.runsDir = resolve(value);
    } else if (arg.startsWith("--runs-dir=")) {
      options.runsDir = resolve(arg.slice("--runs-dir=".length));
    } else if (arg === "--config") {
      const value = args[++i];
      if (!value) throw new Error("--config requires a path");
      options.config = resolve(value);
    } else if (arg.startsWith("--config=")) {
      options.config = resolve(arg.slice("--config=".length));
    } else {
      throw new Error(`Unknown capture argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
pi-harness eval - Run tracked eval cases in isolated git worktrees

Usage:
  pi-harness eval [options]
  pi-harness eval capture --run <id> [options]

Options:
  --list              List discovered cases (id + description); do not run
  --case <id>         Run one case (repeatable; comma-separated ids allowed)
  --models <m1,m2>    Run selected cases across models head-to-head
  --model <m>         Repeatable alias for --models (cumulative)
  --concurrency <n>   Max parallel isolated worktree runs (default: 1)
  --trials <n>        Repeat each (case, model) pair n times (default: 1)
  --json              Emit a machine-readable JSON summary to stdout
  --config <path>     Path to suite config (default: .pi/evals.json)
  --llm-judge         Opt in to an advisory LLM judge (also EVAL_LLM_JUDGE=1)
  -h, --help          Show this help

Capture options:
  --run <id>          Required. Correlated runId from run-log / usage-meter
  --id <case-id>      Case id to write (default: captured-<runId>)
  --out <path>        Output file (default: evals/cases/<id>.json)
  --runs-dir <dir>    Runs directory (default: .pi/runs)
  --force             Overwrite an existing case file
  --json              Emit capture result as JSON
  --config <path>     Suite config used to resolve project root

Exit codes:
  0  all selected cases passed (or capture wrote a case)
  1  one or more cases failed grading
  2  invalid config/schema/unknown case id/runtime setup error / capture failure

Suite defaults: optional models / concurrency / trials in .pi/evals.json.
Multi-model or multi-trial runs print a comparison table (pass rate, mean
rubric, tokens/cost, duration) and include comparison aggregates in --json.
Rubric scores are offline and deterministic (0–100 weighted from grader outcomes).
The LLM judge is advisory only and never changes exit codes.
Cases live under the suite's casesDir (default: evals/cases) as .json or .jsonl.
Mock runner mode needs no API keys; use runner=pi for a headless Pi session.
`);
}

function resolveCaptureProjectRoot(configPath: string): string {
  const loaded = loadEvalSuite(configPath);
  if (loaded.success) return loaded.suite.projectRoot;
  const parent = dirname(resolve(configPath));
  if (basename(parent) === ".pi") return dirname(parent);
  if (existsSync(parent)) return parent;
  return process.cwd();
}

export async function runEval(args: string[]): Promise<number> {
  let parsed: ParsedEvalCli;
  try {
    parsed = parseEvalArgs(args);
  } catch (err) {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    return EVAL_EXIT.setupError;
  }

  if (parsed.mode === "capture") {
    const options = parsed.options;
    if (options.help) {
      printHelp();
      return EVAL_EXIT.allPassed;
    }
    if (!options.runId) {
      console.error(redactSecrets("capture requires --run <id>"));
      return EVAL_EXIT.setupError;
    }

    const projectRoot = resolveCaptureProjectRoot(options.config);
    const captureOpts: Parameters<typeof captureEvalCase>[0] = {
      runId: options.runId,
      projectRoot,
      force: options.force,
    };
    if (options.caseId !== undefined) captureOpts.caseId = options.caseId;
    if (options.outPath !== undefined) captureOpts.outPath = options.outPath;
    if (options.runsDir !== undefined) captureOpts.runsDir = options.runsDir;

    const result = captureEvalCase(captureOpts);
    if (!result.ok) {
      console.error(redactSecrets(result.error));
      return EVAL_EXIT.setupError;
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            casePath: result.casePath,
            case: result.evalCase,
            run: result.run,
          },
          null,
          2
        )
      );
    } else {
      console.log(
        redactSecrets(
          `Captured run ${result.run.runId} → ${result.casePath} (case id: ${result.evalCase.id})`
        )
      );
    }
    return EVAL_EXIT.allPassed;
  }

  const options = parsed.options;

  if (options.help) {
    printHelp();
    return EVAL_EXIT.allPassed;
  }

  const loaded = loadEvalSuite(options.config);
  if (!loaded.success) {
    console.error(redactSecrets(loaded.error));
    for (const detail of loaded.details ?? []) {
      console.error(redactSecrets(`  - ${detail.path}: ${detail.message}`));
    }
    return EVAL_EXIT.setupError;
  }

  let benchmark: { models: string[]; concurrency: number; trials: number };
  try {
    const resolveOpts: Parameters<typeof resolveBenchmarkOptions>[0] = {
      suite: loaded.suite,
    };
    if (options.models !== undefined) resolveOpts.models = options.models;
    if (options.concurrency !== undefined) resolveOpts.concurrency = options.concurrency;
    if (options.trials !== undefined) resolveOpts.trials = options.trials;
    benchmark = resolveBenchmarkOptions(resolveOpts);
  } catch (err) {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    return EVAL_EXIT.setupError;
  }

  const selected = selectCases(loaded.cases, options.caseIds);
  if (!selected.ok) {
    console.error(redactSecrets(selected.error));
    return EVAL_EXIT.setupError;
  }

  if (options.list) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            configPath: loaded.suite.configPath,
            models: benchmark.models,
            concurrency: benchmark.concurrency,
            trials: benchmark.trials,
            cases: selected.cases.map((c) => ({
              id: c.id,
              description: c.description ?? "",
              tags: c.tags ?? [],
              runner: c.runner ?? loaded.suite.defaultRunner,
            })),
          },
          null,
          2
        )
      );
    } else {
      console.log(`pi-harness eval — ${selected.cases.length} case(s) from ${loaded.suite.configPath}`);
      for (const c of selected.cases) {
        const desc = c.description ? ` — ${c.description}` : "";
        console.log(`  ${c.id}${desc}`);
      }
    }
    return EVAL_EXIT.allPassed;
  }

  if (selected.cases.length === 0) {
    console.error("No eval cases selected");
    return EVAL_EXIT.setupError;
  }

  const llmJudge = isLlmJudgeEnabled(options.llmJudge);
  const summary = await runEvalSuite(selected.cases, loaded.suite, {
    llmJudge: { enabled: llmJudge },
    models: benchmark.models,
    concurrency: benchmark.concurrency,
    trials: benchmark.trials,
  });

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatHumanSummary(summary));
  }

  // Setup errors recorded on individual cases (e.g. worktree failure) → exit 2
  const setupFailed = summary.cases.some((c) => c.error && c.graders.length === 0 && !c.passed);
  if (setupFailed && summary.passed === 0 && summary.failed === summary.total) {
    // Distinguish pure setup failures (all cases errored before grading) from grading fails.
    const allSetup = summary.cases.every((c) => Boolean(c.error) && c.graders.length === 0);
    if (allSetup) return EVAL_EXIT.setupError;
  }

  return summary.failed === 0 ? EVAL_EXIT.allPassed : EVAL_EXIT.gradingFailed;
}

export function run(args: string[]): void {
  runEval(args)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
      process.exitCode = EVAL_EXIT.setupError;
    });
}

const isDirect =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("cli/eval.ts") || process.argv[1].endsWith("cli/eval.js"));

if (isDirect) {
  run(process.argv.slice(2));
}
