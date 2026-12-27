/**
 * Load `.pi/evals.json` and discover tracked eval cases (JSON / JSONL).
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ValidationError } from "../config/validator.js";
import { isPathInsideRoot } from "../utils/path-matcher.js";
import { validateEvalCase, validateSuiteConfig } from "./validator.js";
import type { EvalCase, EvalSuiteConfig, EvalSuiteConfigResolved } from "./types.js";

const DEFAULT_CASES_DIR = "evals/cases";
const DEFAULT_BASE_REF = "HEAD";
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RUNNER = "mock" as const;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_TRIALS = 1;

export interface LoadSuiteResult {
  success: true;
  suite: EvalSuiteConfigResolved;
  cases: EvalCase[];
}

export interface LoadSuiteError {
  success: false;
  error: string;
  details?: ValidationError[];
}

export type LoadEvalSuiteResult = LoadSuiteResult | LoadSuiteError;

export function defaultEvalConfigPath(cwd: string = process.cwd()): string {
  return join(resolve(cwd), ".pi", "evals.json");
}

function findGitRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Project root for resolving `casesDir` and creating worktrees.
 * Prefers the git root; falls back to the parent of `.pi/` or the config directory.
 */
function resolveProjectRoot(configPath: string): string {
  const abs = resolve(configPath);
  const parent = dirname(abs);
  const gitRoot = findGitRoot(parent);
  if (gitRoot) return gitRoot;
  if (basename(parent) === ".pi") return dirname(parent);
  return parent;
}

function applySuiteDefaults(
  raw: EvalSuiteConfig,
  configPath: string
): EvalSuiteConfigResolved {
  const projectRoot = resolveProjectRoot(configPath);
  const resolved: EvalSuiteConfigResolved = {
    casesDir: raw.casesDir ?? DEFAULT_CASES_DIR,
    baseRef: raw.baseRef ?? DEFAULT_BASE_REF,
    defaultTimeoutMs: raw.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    defaultRunner: raw.defaultRunner ?? DEFAULT_RUNNER,
    models: raw.models ? [...raw.models] : [],
    concurrency: raw.concurrency ?? DEFAULT_CONCURRENCY,
    trials: raw.trials ?? DEFAULT_TRIALS,
    configPath: resolve(configPath),
    projectRoot,
  };
  if (raw.defaultRubric !== undefined) {
    resolved.defaultRubric = raw.defaultRubric;
  }
  return resolved;
}

/** Parse `--models` / `--model` values: repeatable flags and comma-separated lists. */
export function parseModelArgs(values: string[]): string[] {
  const models: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const model = part.trim();
      if (model) models.push(model);
    }
  }
  return models;
}

/**
 * Resolve models / concurrency / trials from CLI overrides and suite defaults.
 * CLI values win when provided; invalid values throw (caller maps to exit 2).
 */
export function resolveBenchmarkOptions(options: {
  suite: EvalSuiteConfigResolved;
  models?: string[];
  concurrency?: number;
  trials?: number;
}): { models: string[]; concurrency: number; trials: number } {
  const models =
    options.models !== undefined ? options.models : options.suite.models;
  const concurrency =
    options.concurrency !== undefined ? options.concurrency : options.suite.concurrency;
  const trials = options.trials !== undefined ? options.trials : options.suite.trials;

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`--concurrency must be a positive integer (got ${concurrency})`);
  }
  if (!Number.isInteger(trials) || trials < 1) {
    throw new Error(`--trials must be a positive integer (got ${trials})`);
  }
  for (const m of models) {
    if (!m || m.trim().length === 0) {
      throw new Error("model names must be non-empty strings");
    }
  }
  return { models: [...models], concurrency, trials };
}

function parseJsonlCases(raw: string, source: string): { cases: unknown[]; error?: string } {
  const cases: unknown[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("//") || line.startsWith("#")) continue;
    try {
      cases.push(JSON.parse(line));
    } catch (err) {
      return {
        cases: [],
        error: `Invalid JSONL in ${source} line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { cases };
}

function loadCasesFromFile(filePath: string): { cases: unknown[]; error?: string } {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    return { cases: [], error: `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (filePath.endsWith(".jsonl")) {
    return parseJsonlCases(raw, filePath);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      cases: [],
      error: `Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (Array.isArray(parsed)) return { cases: parsed };
  return { cases: [parsed] };
}

function listCaseFiles(casesDir: string): string[] {
  if (!existsSync(casesDir)) return [];
  const entries = readdirSync(casesDir);
  return entries
    .filter((name) => name.endsWith(".json") || name.endsWith(".jsonl"))
    .map((name) => join(casesDir, name))
    .filter((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function validateAndCollect(rawCases: unknown[], sourceLabel: string): LoadEvalSuiteResult | { cases: EvalCase[] } {
  const cases: EvalCase[] = [];
  const errors: ValidationError[] = [];

  for (let i = 0; i < rawCases.length; i++) {
    const item = rawCases[i];
    const validation = validateEvalCase(item);
    if (!validation.valid) {
      for (const err of validation.errors) {
        errors.push({
          path: `${sourceLabel}[${i}]${err.path ? `.${err.path}` : ""}`,
          message: err.message,
        });
      }
      continue;
    }
    cases.push(item as EvalCase);
  }

  if (errors.length > 0) {
    return {
      success: false,
      error: `Invalid eval case(s): ${errors.length} error(s)`,
      details: errors,
    };
  }

  return { cases };
}

/**
 * Load suite config and discover cases under `casesDir`.
 * Duplicate case ids are a setup error.
 */
export function loadEvalSuite(configPath: string): LoadEvalSuiteResult {
  const absConfig = resolve(configPath);
  if (!existsSync(absConfig)) {
    return { success: false, error: `Eval suite config not found: ${absConfig}` };
  }

  let raw: string;
  try {
    raw = readFileSync(absConfig, "utf-8");
  } catch (err) {
    return {
      success: false,
      error: `Failed to read ${absConfig}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      success: false,
      error: `Invalid JSON in ${absConfig}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const suiteValidation = validateSuiteConfig(parsed);
  if (!suiteValidation.valid) {
    return {
      success: false,
      error: `Invalid eval suite config: ${suiteValidation.errors.length} error(s)`,
      details: suiteValidation.errors,
    };
  }

  const suite = applySuiteDefaults(parsed as EvalSuiteConfig, absConfig);
  const casesAbs = resolve(suite.projectRoot, suite.casesDir);
  if (!isPathInsideRoot(casesAbs, suite.projectRoot)) {
    return {
      success: false,
      error: `Eval casesDir must stay inside the project root (got ${suite.casesDir})`,
    };
  }
  const files = listCaseFiles(casesAbs);
  for (const file of files) {
    if (!isPathInsideRoot(file, suite.projectRoot)) {
      return {
        success: false,
        error: `Eval case file must stay inside the project root (got ${file})`,
      };
    }
  }

  if (files.length === 0) {
    return {
      success: false,
      error: `No eval case files found in ${casesAbs} (expected .json or .jsonl)`,
    };
  }

  const allRaw: unknown[] = [];
  for (const file of files) {
    const loaded = loadCasesFromFile(file);
    if (loaded.error) {
      return { success: false, error: loaded.error };
    }
    allRaw.push(...loaded.cases);
  }

  const collected = validateAndCollect(allRaw, "cases");
  if ("success" in collected && collected.success === false) {
    return collected;
  }

  const cases = (collected as { cases: EvalCase[] }).cases;
  const seen = new Map<string, number>();
  for (const c of cases) {
    seen.set(c.id, (seen.get(c.id) ?? 0) + 1);
  }
  const dupes = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  if (dupes.length > 0) {
    return {
      success: false,
      error: `Duplicate eval case id(s): ${dupes.join(", ")}`,
    };
  }

  return { success: true, suite, cases };
}

/** Select cases by id; unknown ids are a setup error. */
export function selectCases(cases: EvalCase[], ids: string[]): { ok: true; cases: EvalCase[] } | { ok: false; error: string } {
  if (ids.length === 0) return { ok: true, cases };

  const byId = new Map(cases.map((c) => [c.id, c]));
  const selected: EvalCase[] = [];
  const missing: string[] = [];

  for (const id of ids) {
    const found = byId.get(id);
    if (!found) missing.push(id);
    else selected.push(found);
  }

  if (missing.length > 0) {
    return { ok: false, error: `Unknown eval case id(s): ${missing.join(", ")}` };
  }
  return { ok: true, cases: selected };
}

/** Parse `--case` values: repeatable flags and comma-separated lists. */
export function parseCaseIdArgs(values: string[]): string[] {
  const ids: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const id = part.trim();
      if (id) ids.push(id);
    }
  }
  return ids;
}
