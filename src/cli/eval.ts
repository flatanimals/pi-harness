#!/usr/bin/env node
/**
 * pi-harness eval — run tracked eval cases in isolated git worktrees.
 *
 * Usage:
 *   pi-harness eval [--list] [--case <id>] [--json] [--config <path>]
 *
 * Exit codes:
 *   0  all selected cases passed
 *   1  one or more cases failed grading
 *   2  invalid config/schema/unknown case id/runtime setup error
 */

import { resolve } from "node:path";
import { redactSecrets } from "../secret-scan/redact.js";
import {
  defaultEvalConfigPath,
  loadEvalSuite,
  parseCaseIdArgs,
  selectCases,
} from "../eval/loader.js";
import { formatHumanSummary, runEvalSuite } from "../eval/runner.js";
import { EVAL_EXIT } from "../eval/types.js";

export interface EvalCliOptions {
  list: boolean;
  json: boolean;
  config: string;
  caseIds: string[];
  help: boolean;
}

export function parseEvalArgs(args: string[]): EvalCliOptions {
  const options: EvalCliOptions = {
    list: false,
    json: false,
    config: defaultEvalConfigPath(),
    caseIds: [],
    help: false,
  };

  const caseValues: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--config") {
      const value = args[++i];
      if (!value) throw new Error("--config requires a path");
      options.config = resolve(value);
    } else if (arg === "--case") {
      const value = args[++i];
      if (!value) throw new Error("--case requires an id");
      caseValues.push(value);
    } else if (arg.startsWith("--case=")) {
      caseValues.push(arg.slice("--case=".length));
    } else if (arg.startsWith("--config=")) {
      options.config = resolve(arg.slice("--config=".length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.caseIds = parseCaseIdArgs(caseValues);
  return options;
}

function printHelp(): void {
  console.log(`
pi-harness eval - Run tracked eval cases in isolated git worktrees

Usage:
  pi-harness eval [options]

Options:
  --list              List discovered cases (id + description); do not run
  --case <id>         Run one case (repeatable; comma-separated ids allowed)
  --json              Emit a machine-readable JSON summary to stdout
  --config <path>     Path to suite config (default: .pi/evals.json)
  -h, --help          Show this help

Exit codes:
  0  all selected cases passed
  1  one or more cases failed grading
  2  invalid config/schema/unknown case id/runtime setup error

Cases live under the suite's casesDir (default: evals/cases) as .json or .jsonl.
Mock runner mode needs no API keys; use runner=pi for a headless Pi session.
`);
}

export async function runEval(args: string[]): Promise<number> {
  let options: EvalCliOptions;
  try {
    options = parseEvalArgs(args);
  } catch (err) {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    return EVAL_EXIT.setupError;
  }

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

  const summary = await runEvalSuite(selected.cases, loaded.suite);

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
