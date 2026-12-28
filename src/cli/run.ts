#!/usr/bin/env node
/**
 * pi-harness run — contained headless Pi session in a named-branch worktree.
 *
 * Usage:
 *   pi-harness run [--prompt <text>] [--prompt-file <path>] [--base-ref <ref>]
 *                  [--push-branch] [--max-cost <usd>] [--max-turns <n>]
 *                  [--max-wall-clock <duration>] [--env-mode allowlist|inherit]
 *                  [--allow-env <name>] [--allow-path <pattern>]
 *                  [--reference-suite <manifest.json>]
 *                  [--reference-dir <dir>] [--reference-command <cmd>]
 *                  [--reference-timeout <ms>]
 *   pi-harness run prune
 *
 * Exit codes are run-specific (see RUN_EXIT). They are not EVAL_EXIT.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getDefaultConfig, loadConfigFromRaw } from "../config/loader.js";
import { isCliProjectTrusted } from "../config/cli-trust.js";
import { restrictUntrustedConfig } from "../config/trust.js";
import type { ChildEnvMode, HarnessConfigWithDefaults } from "../config/types.js";
import { checkPiOnPath, runPiSession } from "../eval/pi-runner.js";
import { generateRunId } from "../extensions/lifecycle.js";
import { redactSecrets } from "../secret-scan/redact.js";
import {
  budgetEnvOverlay,
  parseWallClockDuration,
  resolveBudget,
  type ResolvedBudget,
} from "../run/budget.js";
import {
  dirtyWorktreeInstructions,
  evaluateHandoff,
  formatHandoffReport,
  readHandoffReport,
  selectHandoffEvalCases,
  validateHandoffEvalSelection,
  writeHandoffReport,
  type HandoffReport,
} from "../run/handoff.js";
import {
  bootstrapWorktreeNodeModules,
  createContainedWorktree,
  pruneContainedWorktrees,
  pushContainedBranch,
  removeCleanContainedWorktree,
  worktreeIsDirty,
  worktreeStatusSummary,
} from "../run/worktree.js";
import type { BudgetSnapshot } from "../extensions/budget-gate.js";
import { assertGitRepo } from "../eval/worktree.js";
import { defaultEvalConfigPath, loadEvalSuite, selectCases } from "../eval/loader.js";
import { spawnSync } from "node:child_process";
import {
  buildChildEnv,
  isEnvVarName,
  resolveChildEnvPolicy,
  setActivePiChildEnv,
  setActiveRunChildEnv,
  spawnChildEnv,
} from "../run/child-env.js";
import { computeHandoffProvenance, hashEvalSuite } from "../run/provenance.js";
import { freezeReferenceSuite, type FrozenReferenceSuite } from "../run/reference-tests.js";
import { ALLOWED_PATHS_ENV, freezeAllowedPaths } from "../run/allowed-paths.js";

/** CLI exit codes for `pi-harness run`. Distinct from EVAL_EXIT. */
export const RUN_EXIT = {
  success: 0,
  blocked: 10,
  budgetExceeded: 11,
  checksFailed: 12,
  dirtyWorktree: 13,
  setupError: 14,
  runnerError: 15,
} as const;

export interface RunCliOptions {
  prune: boolean;
  help: boolean;
  prompt?: string;
  promptFile?: string;
  baseRef: string;
  pushBranch: boolean;
  maxCostUsd?: number;
  maxTurns?: number;
  maxWallClockMs?: number;
  envMode?: ChildEnvMode;
  allowEnv: string[];
  allowPath: string[];
  referenceSuite?: string;
  referenceDir?: string;
  referenceCommands: string[];
  referenceTimeoutMs?: number;
}

export interface PiSessionResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface RunDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  generateRunId?: () => string;
  checkPiOnPath?: () => boolean;
  runPi?: (options: {
    cwd: string;
    prompt: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
  }) => Promise<PiSessionResult>;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

function parsePositiveNumber(flag: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${flag} must be a positive number (got ${raw})`);
  }
  return n;
}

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

export function parseRunArgs(args: string[]): RunCliOptions {
  const options: RunCliOptions = {
    prune: false,
    help: false,
    baseRef: "HEAD",
    pushBranch: false,
    allowEnv: [],
    allowPath: [],
    referenceCommands: [],
  };

  if (args[0] === "prune") {
    options.prune = true;
    for (const arg of args.slice(1)) {
      if (arg === "--help" || arg === "-h") options.help = true;
      else throw new Error(`Unknown argument: ${arg}`);
    }
    return options;
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--push-branch") options.pushBranch = true;
    else if (arg === "--prompt") {
      const value = args[++i];
      if (!value) throw new Error("--prompt requires text");
      options.prompt = value;
    } else if (arg.startsWith("--prompt=")) {
      options.prompt = arg.slice("--prompt=".length);
    } else if (arg === "--prompt-file") {
      const value = args[++i];
      if (!value) throw new Error("--prompt-file requires a path");
      options.promptFile = resolve(value);
    } else if (arg.startsWith("--prompt-file=")) {
      options.promptFile = resolve(arg.slice("--prompt-file=".length));
    } else if (arg === "--base-ref") {
      const value = args[++i];
      if (!value) throw new Error("--base-ref requires a ref");
      options.baseRef = value;
    } else if (arg.startsWith("--base-ref=")) {
      options.baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--max-cost") {
      const value = args[++i];
      if (!value) throw new Error("--max-cost requires a USD amount");
      options.maxCostUsd = parsePositiveNumber("--max-cost", value);
    } else if (arg.startsWith("--max-cost=")) {
      options.maxCostUsd = parsePositiveNumber("--max-cost", arg.slice("--max-cost=".length));
    } else if (arg === "--max-turns") {
      const value = args[++i];
      if (!value) throw new Error("--max-turns requires a positive integer");
      options.maxTurns = parsePositiveInt("--max-turns", value);
    } else if (arg.startsWith("--max-turns=")) {
      options.maxTurns = parsePositiveInt("--max-turns", arg.slice("--max-turns=".length));
    } else if (arg === "--max-wall-clock") {
      const value = args[++i];
      if (!value) throw new Error("--max-wall-clock requires a duration");
      options.maxWallClockMs = parseWallClockDuration(value);
    } else if (arg.startsWith("--max-wall-clock=")) {
      options.maxWallClockMs = parseWallClockDuration(arg.slice("--max-wall-clock=".length));
    } else if (arg === "--env-mode") {
      const value = args[++i];
      if (value !== "allowlist" && value !== "inherit") {
        throw new Error('--env-mode must be "allowlist" or "inherit"');
      }
      options.envMode = value;
    } else if (arg.startsWith("--env-mode=")) {
      const value = arg.slice("--env-mode=".length);
      if (value !== "allowlist" && value !== "inherit") {
        throw new Error('--env-mode must be "allowlist" or "inherit"');
      }
      options.envMode = value;
    } else if (arg === "--allow-env") {
      const value = args[++i];
      if (!value) throw new Error("--allow-env requires a variable name");
      if (!isEnvVarName(value)) throw new Error(`--allow-env name is invalid: ${value}`);
      options.allowEnv.push(value);
    } else if (arg.startsWith("--allow-env=")) {
      const value = arg.slice("--allow-env=".length);
      if (!value) throw new Error("--allow-env requires a variable name");
      if (!isEnvVarName(value)) throw new Error(`--allow-env name is invalid: ${value}`);
      options.allowEnv.push(value);
    } else if (arg === "--allow-path") {
      const value = args[++i];
      if (value === undefined) throw new Error("--allow-path requires a pattern");
      options.allowPath.push(value);
    } else if (arg.startsWith("--allow-path=")) {
      options.allowPath.push(arg.slice("--allow-path=".length));
    } else if (arg === "--reference-suite") {
      const value = args[++i];
      if (!value) throw new Error("--reference-suite requires a path");
      options.referenceSuite = resolve(value);
    } else if (arg.startsWith("--reference-suite=")) {
      options.referenceSuite = resolve(arg.slice("--reference-suite=".length));
    } else if (arg === "--reference-dir") {
      const value = args[++i];
      if (!value) throw new Error("--reference-dir requires a path");
      options.referenceDir = resolve(value);
    } else if (arg.startsWith("--reference-dir=")) {
      options.referenceDir = resolve(arg.slice("--reference-dir=".length));
    } else if (arg === "--reference-command") {
      const value = args[++i];
      if (!value) throw new Error("--reference-command requires a command");
      options.referenceCommands.push(value);
    } else if (arg.startsWith("--reference-command=")) {
      const value = arg.slice("--reference-command=".length);
      if (!value) throw new Error("--reference-command requires a command");
      options.referenceCommands.push(value);
    } else if (arg === "--reference-timeout") {
      const value = args[++i];
      if (!value) throw new Error("--reference-timeout requires milliseconds");
      options.referenceTimeoutMs = parsePositiveInt("--reference-timeout", value);
    } else if (arg.startsWith("--reference-timeout=")) {
      options.referenceTimeoutMs = parsePositiveInt(
        "--reference-timeout",
        arg.slice("--reference-timeout=".length)
      );
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(log: (line: string) => void): void {
  log(`
pi-harness run - Contained headless Pi session in a named-branch worktree

Usage:
  pi-harness run --prompt <text> [options]
  pi-harness run --prompt-file <path> [options]
  pi-harness run prune

Options:
  --prompt <text>           Prompt for the headless Pi session
  --prompt-file <path>      Read the prompt from a file
  --base-ref <ref>          Git ref the worktree is created from (default: HEAD)
  --push-branch             Push agent/<runId> after a successful handoff (default: local-only)
  --max-cost <usd>          Cost cap in USD (overrides harness.json; default: 5)
  --max-turns <n>           Turn cap (overrides harness.json; default: 50)
  --max-wall-clock <dur>    Wall-clock cap (ms, or 30s / 5m / 1h; default: 1800000)
  --env-mode <mode>         Child env policy: allowlist (default) or inherit
  --allow-env <name>        Extra host env var to pass in allowlist mode (repeatable)
  --allow-path <pattern>    Repo-relative path glob this task may change (repeatable).
                            Anchored at the repo root: * matches one segment, ** matches
                            any segments, trailing / matches descendants. Leading ! is rejected.
  --reference-suite <path>  Immutable reference-suite manifest (overrides harness.json)
  --reference-dir <path>    Overlay directory for reference tests
  --reference-command <cmd> Reference test command (repeatable)
  --reference-timeout <ms>  Default timeout for reference commands that omit timeout
  -h, --help                Show this help

Exit codes:
  0   clean handoff
  10  containment or headless approval blocked
  11  budget exceeded (in-session trip or wall-clock process kill)
  12  handoff failed (checks, evals, reference tests, or --allow-path)
  13  dirty worktree left for inspection
  14  setup error
  15  runner error
`);
}

function resolvePrompt(options: RunCliOptions): string {
  if (options.prompt && options.promptFile) {
    throw new Error("Pass either --prompt or --prompt-file, not both");
  }
  if (options.promptFile) {
    return readFileSync(options.promptFile, "utf-8");
  }
  if (options.prompt && options.prompt.length > 0) return options.prompt;
  throw new Error("pi-harness run requires --prompt <text> or --prompt-file <path>");
}

function formatBudget(budget: ResolvedBudget): string {
  return `maxCostUsd=${budget.maxCostUsd} maxTurns=${budget.maxTurns} maxWallClockMs=${budget.maxWallClockMs}`;
}

export interface BudgetExceededReport {
  budget: string;
  reason: string;
  totals?: Record<string, unknown>;
}

/** Read a Slice 2 budget-exceeded event from the worktree run-log, if present. */
export function readBudgetExceededReport(cwd: string, logDir = ".pi/runs"): BudgetExceededReport | null {
  const dir = resolve(cwd, logDir);
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl") || name.endsWith(".usage.jsonl")) continue;
    const text = readFileSync(join(dir, name), "utf-8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as {
          event?: string;
          data?: { budget?: unknown; reason?: unknown; totals?: unknown; budgetExceeded?: unknown };
        };
        if (entry.event === "budget-exceeded" && entry.data) {
          return {
            budget: String(entry.data.budget ?? "unknown"),
            reason: String(entry.data.reason ?? "budget exceeded"),
            ...(entry.data.totals && typeof entry.data.totals === "object"
              ? { totals: entry.data.totals as Record<string, unknown> }
              : {}),
          };
        }
        if (entry.event === "end" && entry.data?.budgetExceeded && typeof entry.data.budgetExceeded === "object") {
          const trip = entry.data.budgetExceeded as { budget?: unknown; reason?: unknown; totals?: unknown };
          return {
            budget: String(trip.budget ?? "unknown"),
            reason: String(trip.reason ?? "budget exceeded"),
            ...(trip.totals && typeof trip.totals === "object"
              ? { totals: trip.totals as Record<string, unknown> }
              : {}),
          };
        }
      } catch {
        // skip malformed lines
      }
    }
  }
  return null;
}

function readRunLogFlag(cwd: string, eventName: string, logDir = ".pi/runs"): boolean {
  const dir = resolve(cwd, logDir);
  if (!existsSync(dir)) return false;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl") || name.endsWith(".usage.jsonl")) continue;
    const text = readFileSync(join(dir, name), "utf-8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as {
          event?: string;
          data?: { approvalDecisions?: Array<{ decision?: unknown }> };
        };
        if (entry.event === eventName) return true;
        if (
          eventName === "approval-blocked" &&
          entry.event === "end" &&
          Array.isArray(entry.data?.approvalDecisions) &&
          entry.data.approvalDecisions.some((d) => d.decision === "blocked-headless")
        ) {
          return true;
        }
      } catch {
        // skip malformed lines
      }
    }
  }
  return false;
}

function readContainmentBlocked(cwd: string, logDir = ".pi/runs"): boolean {
  return readRunLogFlag(cwd, "containment-blocked", logDir);
}

function readApprovalBlocked(cwd: string, logDir = ".pi/runs"): boolean {
  return readRunLogFlag(cwd, "approval-blocked", logDir);
}

function remainingFromResolved(
  resolved: ResolvedBudget,
  used: BudgetSnapshot["used"]
): BudgetSnapshot["remaining"] {
  return {
    costUsd: Math.max(0, resolved.maxCostUsd - used.costUsd),
    turns: Math.max(0, resolved.maxTurns - used.turns),
    wallClockMs: Math.max(0, resolved.maxWallClockMs - used.wallClockMs),
  };
}

/** Session telemetry lives in the Pi process; overlay the launcher's resolved caps. */
export function launcherBudgetSnapshot(
  resolved: ResolvedBudget,
  previous: HandoffReport | null,
  budgetReport: BudgetExceededReport | null
): BudgetSnapshot {
  const previousUsed = previous?.budgetSnapshot?.used;
  const totals = budgetReport?.totals;
  const used: BudgetSnapshot["used"] = {
    costUsd: previousUsed?.costUsd ?? (typeof totals?.costUsd === "number" ? totals.costUsd : 0),
    turns: previousUsed?.turns ?? (typeof totals?.turns === "number" ? totals.turns : 0),
    wallClockMs:
      previousUsed?.wallClockMs ?? (typeof totals?.wallClockMs === "number" ? totals.wallClockMs : 0),
    toolRetries:
      previousUsed?.toolRetries ??
      (totals?.toolRetries && typeof totals.toolRetries === "object"
        ? (totals.toolRetries as Record<string, number>)
        : {}),
  };
  const snapshot: BudgetSnapshot = {
    resolved: {
      maxCostUsd: resolved.maxCostUsd,
      maxTurns: resolved.maxTurns,
      maxWallClockMs: resolved.maxWallClockMs,
      ...(previous?.budgetSnapshot?.resolved.maxToolRetries !== undefined
        ? { maxToolRetries: previous.budgetSnapshot.resolved.maxToolRetries }
        : {}),
    },
    used,
    remaining: remainingFromResolved(resolved, used),
    exceeded: previous?.budgetSnapshot?.exceeded === true || budgetReport !== null,
  };
  const reason = previous?.reason ?? budgetReport?.reason;
  if ((previous?.budgetSnapshot?.exceeded || budgetReport) && reason !== undefined) {
    snapshot.reason = reason;
  }
  return snapshot;
}

function gitShow(cwd: string, spec: string): string | undefined {
  const result = spawnSync("git", ["show", spec], {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv(),
  });
  if (result.status !== 0) return undefined;
  return result.stdout ?? "";
}

function configPathAtCommit(cwd: string, baseCommit: string): string | undefined {
  for (const rel of [".pi/harness.json", "harness.json"]) {
    const probe = spawnSync("git", ["cat-file", "-e", `${baseCommit}:${rel}`], {
      cwd,
      encoding: "utf-8",
      env: spawnChildEnv(),
    });
    if (probe.status === 0) return rel;
  }
  return undefined;
}

function loadRunConfig(
  cwd: string,
  baseCommit: string
): { ok: true; config: HarnessConfigWithDefaults; trusted: boolean; ignored: string[] } | { ok: false; error: string } {
  const rel = configPathAtCommit(cwd, baseCommit);
  if (!rel) return { ok: true, config: getDefaultConfig(), trusted: true, ignored: [] };
  const raw = gitShow(cwd, `${baseCommit}:${rel}`);
  if (raw === undefined) {
    return { ok: false, error: `Failed to read ${rel} at ${baseCommit}` };
  }
  const loaded = loadConfigFromRaw(raw, `${baseCommit}:${rel}`);
  if (!loaded.success) {
    const details = (loaded.details ?? []).map((d) => `${d.path}: ${d.message}`).join("; ");
    return { ok: false, error: details ? `${loaded.error} (${details})` : loaded.error };
  }
  if (isCliProjectTrusted(cwd)) {
    return { ok: true, config: loaded.config, trusted: true, ignored: [] };
  }
  const restricted = restrictUntrustedConfig(loaded.config, getDefaultConfig());
  return { ok: true, config: restricted.config, trusted: false, ignored: restricted.ignored };
}

function validateHandoffSetup(
  cwd: string,
  config: HarnessConfigWithDefaults
): string | null {
  const selectionError = validateHandoffEvalSelection(config.handoff);
  if (selectionError) return selectionError;
  if (!config.handoff.requireEval) return null;

  const loaded = loadEvalSuite(defaultEvalConfigPath(cwd));
  if (!loaded.success) return loaded.error;
  const selected = selectHandoffEvalCases(loaded.cases, {
    evalTags: config.handoff.evalTags,
    evalCaseIds: config.handoff.evalCaseIds,
  });
  if (!selected.ok) return selected.error;
  if (selected.cases.length === 0) return "handoff.requireEval selected no eval cases";
  if (config.handoff.evalCaseIds.length > 0) {
    const ids = selectCases(loaded.cases, config.handoff.evalCaseIds);
    if (!ids.ok) return ids.error;
  }
  return null;
}

function exitForReport(
  report: HandoffReport,
  sessionCode: number,
  containmentBlocked: boolean,
  approvalBlocked: boolean
): number {
  if (report.status === "budget-exceeded") return RUN_EXIT.budgetExceeded;
  if (report.status === "dirty-worktree") return RUN_EXIT.dirtyWorktree;
  if (report.status === "blocked-at-handoff") return RUN_EXIT.checksFailed;
  if (report.status === "approval-blocked" || containmentBlocked || approvalBlocked) return RUN_EXIT.blocked;
  if (sessionCode !== 0) return RUN_EXIT.runnerError;
  return RUN_EXIT.success;
}

export async function runContained(args: string[], deps: RunDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string) => console.error(line));
  const cwd = deps.cwd ?? process.cwd();

  let options: RunCliOptions;
  try {
    options = parseRunArgs(args);
  } catch (err) {
    error(redactSecrets(err instanceof Error ? err.message : String(err)));
    return RUN_EXIT.setupError;
  }

  if (options.help) {
    printHelp(log);
    return RUN_EXIT.success;
  }

  installRunChildEnv({ mode: "allowlist", allow: [] }, deps.env);

  try {
    const repoCheck = assertGitRepo(cwd);
    if (!repoCheck.ok) {
      error(repoCheck.error);
      return RUN_EXIT.setupError;
    }

    if (options.prune) {
      const result = pruneContainedWorktrees(cwd);
      if (result.removed.length === 0) {
        log("pi-harness run prune: no leftover contained worktrees");
      } else {
        for (let i = 0; i < result.removed.length; i++) {
          log(`removed worktree ${result.removed[i]} (kept branch ${result.keptBranches[i]})`);
        }
      }
      return RUN_EXIT.success;
    }

    let prompt: string;
    try {
      prompt = resolvePrompt(options);
    } catch (err) {
      error(redactSecrets(err instanceof Error ? err.message : String(err)));
      return RUN_EXIT.setupError;
    }

    const resolvedBase = spawnSync("git", ["rev-parse", "--verify", `${options.baseRef}^{commit}`], {
      cwd,
      encoding: "utf-8",
      env: spawnChildEnv(),
    });
    if (resolvedBase.status !== 0) {
      error(`Invalid baseRef "${options.baseRef}": ${(resolvedBase.stderr || resolvedBase.stdout).trim()}`);
      return RUN_EXIT.setupError;
    }
    const baseSha = resolvedBase.stdout.trim();

    const loadedConfig = loadRunConfig(cwd, baseSha);
    if (!loadedConfig.ok) {
      error(redactSecrets(loadedConfig.error));
      return RUN_EXIT.setupError;
    }
    const config = loadedConfig.config;
    if (!loadedConfig.trusted && loadedConfig.ignored.length > 0) {
      error(
        `pi-harness: this project is not trusted, so harness.json settings that would weaken the gates were ignored: ${loadedConfig.ignored.join(", ")}. Trust the project to apply them.`
      );
    }
    const handoffSetupError = validateHandoffSetup(cwd, config);
    if (handoffSetupError) {
      error(redactSecrets(handoffSetupError));
      return RUN_EXIT.setupError;
    }
    const cliBudget: { maxCostUsd?: number; maxTurns?: number; maxWallClockMs?: number } = {};
    if (options.maxCostUsd !== undefined) cliBudget.maxCostUsd = options.maxCostUsd;
    if (options.maxTurns !== undefined) cliBudget.maxTurns = options.maxTurns;
    if (options.maxWallClockMs !== undefined) cliBudget.maxWallClockMs = options.maxWallClockMs;
    const budget = resolveBudget(cliBudget, config.budget);
    const envPolicy = resolveChildEnvPolicy(config.containment.env, {
      ...(options.envMode !== undefined ? { mode: options.envMode } : {}),
      allow: options.allowEnv,
    });
    const pushBranch = options.pushBranch || config.handoff.pushBranch;
    const governingConfig: HarnessConfigWithDefaults = {
      ...structuredClone(config),
      containment: { ...structuredClone(config.containment), env: envPolicy },
      budget: {
        ...config.budget,
        maxCostUsd: budget.maxCostUsd,
        maxTurns: budget.maxTurns,
        maxWallClockMs: budget.maxWallClockMs,
      },
      handoff: { ...config.handoff, pushBranch },
    };

    const frozenAllowed = freezeAllowedPaths(options.allowPath);
    if (!frozenAllowed.ok) {
      error(redactSecrets(frozenAllowed.error));
      return RUN_EXIT.setupError;
    }
    const allowedPaths = Object.freeze([...frozenAllowed.allowedPaths]);

    const frozenReference = freezeReferenceSuite({
      repoRoot: cwd,
      defaultTimeoutMs: options.referenceTimeoutMs ?? config.checks.defaultTimeout,
      ...(config.handoff.referenceTests ? { config: config.handoff.referenceTests } : {}),
      cli: {
        ...(options.referenceSuite ? { suitePath: options.referenceSuite } : {}),
        ...(options.referenceDir ? { dir: options.referenceDir } : {}),
        commands: options.referenceCommands,
        ...(options.referenceTimeoutMs !== undefined ? { timeoutMs: options.referenceTimeoutMs } : {}),
      },
    });
    if (!frozenReference.ok) {
      error(redactSecrets(frozenReference.error));
      return RUN_EXIT.setupError;
    }
    if (frozenReference.definition) {
      governingConfig.handoff.referenceTests = structuredClone(frozenReference.definition);
    } else {
      delete governingConfig.handoff.referenceTests;
    }

    installRunChildEnv(envPolicy, deps.env);

    return await runContainedSession({
      cwd,
      prompt,
      options,
      config,
      governingConfig,
      envPolicy,
      budget,
      pushBranch,
      trusted: loadedConfig.trusted,
      baseSha,
      referenceSuite: frozenReference.suite,
      allowedPaths: [...allowedPaths],
      deps,
      log,
      error,
    });
  } finally {
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
  }
}

function installRunChildEnv(
  policy: { mode: ChildEnvMode; allow: string[] },
  overlay?: NodeJS.ProcessEnv
): void {
  setActiveRunChildEnv(
    buildChildEnv({
      source: process.env,
      policy,
      includeProviderKeys: false,
      ...(overlay ? { overlay } : {}),
    })
  );
  setActivePiChildEnv(
    buildChildEnv({
      source: process.env,
      policy,
      includeProviderKeys: true,
      ...(overlay ? { overlay } : {}),
    })
  );
}

interface ContainedSessionArgs {
  cwd: string;
  prompt: string;
  options: RunCliOptions;
  config: HarnessConfigWithDefaults;
  governingConfig: HarnessConfigWithDefaults;
  envPolicy: { mode: ChildEnvMode; allow: string[] };
  budget: ResolvedBudget;
  pushBranch: boolean;
  trusted: boolean;
  baseSha: string;
  referenceSuite: FrozenReferenceSuite | null;
  allowedPaths: string[];
  deps: RunDeps;
  log: (line: string) => void;
  error: (line: string) => void;
}

async function runContainedSession(args: ContainedSessionArgs): Promise<number> {
  const {
    cwd,
    prompt,
    options,
    config,
    governingConfig,
    envPolicy,
    budget,
    pushBranch,
    referenceSuite,
    allowedPaths,
    deps,
    log,
    error,
  } = args;
  const baseSha = args.baseSha;

  const piAvailable = (deps.checkPiOnPath ?? checkPiOnPath)();
  if (!deps.runPi && !piAvailable) {
    error("pi-harness run requires the `pi` binary on PATH");
    return RUN_EXIT.setupError;
  }

  const runId = (deps.generateRunId ?? generateRunId)();
  const created = createContainedWorktree(cwd, runId, options.baseRef);
  if (!created.ok) {
    error(created.error);
    return RUN_EXIT.setupError;
  }

  const { worktree } = created;
  bootstrapWorktreeNodeModules(cwd, worktree.path);
  const overlay: NodeJS.ProcessEnv = {
    ...(deps.env ?? {}),
    PI_HARNESS_CONTAINED: "1",
    PI_HARNESS_RUN_ID: runId,
    PI_HARNESS_BRANCH: worktree.branch,
    PI_HARNESS_BASE_REF: baseSha,
    PI_HARNESS_PUSH_BRANCH: pushBranch ? "1" : "0",
    PI_HARNESS_REPO_ROOT: cwd,
    PI_HARNESS_ENV_MODE: envPolicy.mode,
    PI_HARNESS_ENV_ALLOW: JSON.stringify(envPolicy.allow),
    ...(referenceSuite ? { PI_HARNESS_REFERENCE_TESTS: "1" } : {}),
    ...(allowedPaths.length > 0 ? { [ALLOWED_PATHS_ENV]: JSON.stringify(allowedPaths) } : {}),
    ...budgetEnvOverlay(budget),
  };
  const evalSuiteSha256 = config.handoff.requireEval ? hashEvalSuite(cwd) : undefined;
  const provenance = computeHandoffProvenance({
    repoRoot: cwd,
    baseRef: options.baseRef,
    baseCommit: baseSha,
    config: governingConfig,
    trusted: args.trusted,
    evalsRan: config.handoff.requireEval,
    ...(evalSuiteSha256 ? { evalSuiteSha256 } : {}),
    ...(referenceSuite ? { referenceSuiteSha256: referenceSuite.sha256 } : {}),
    ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
  });
  overlay.PI_HARNESS_PROVENANCE = JSON.stringify(provenance);
  const childEnv = buildChildEnv({
    source: process.env,
    policy: envPolicy,
    overlay,
    includeProviderKeys: false,
  });
  const piEnv = buildChildEnv({
    source: process.env,
    policy: envPolicy,
    overlay,
    includeProviderKeys: true,
  });
  setActiveRunChildEnv(childEnv);
  setActivePiChildEnv(piEnv);

  log(`pi-harness run ${runId}`);
  log(`branch ${worktree.branch}`);
  log(`worktree ${worktree.path}`);
  log(`budget ${formatBudget(budget)}`);

  const spawnPi =
    deps.runPi ??
    (async (session) => {
      const result = await runPiSession({
        cwd: session.cwd,
        prompt: session.prompt,
        timeoutMs: session.timeoutMs,
        env: session.env,
        envComplete: true,
      });
      return { stdout: result.stdout, stderr: result.stderr, code: result.code };
    });

  let session: PiSessionResult;
  try {
    session = await spawnPi({
      cwd: worktree.path,
      prompt,
      timeoutMs: budget.maxWallClockMs,
      env: piEnv,
    });
  } catch (err) {
    error(redactSecrets(err instanceof Error ? err.message : String(err)));
    session = { stdout: "", stderr: "", code: 1 };
  }

  if (session.stdout.trim()) log(session.stdout.trimEnd());
  if (session.stderr.trim()) error(session.stderr.trimEnd());

  const timedOut = session.code === 124;
  const budgetReport = readBudgetExceededReport(worktree.path, config.runLog.dir);
  const budgetHit = timedOut || budgetReport !== null;
  const dirtyIgnore = [config.runLog.dir];
  const dirty = worktreeIsDirty(worktree.path, dirtyIgnore);
  const previous = readHandoffReport(worktree.path, runId, config.runLog.dir);
  const containmentBlocked = readContainmentBlocked(worktree.path, config.runLog.dir);
  const approvalBlocked =
    readApprovalBlocked(worktree.path, config.runLog.dir) || previous?.status === "approval-blocked";
  const budgetSnapshot = launcherBudgetSnapshot(budget, previous, budgetReport);

  const budgetReason = budgetReport
    ? budgetReport.reason
    : timedOut
      ? `wall-clock budget exceeded (${budget.maxWallClockMs}ms); Pi process killed`
      : undefined;
  const report = await evaluateHandoff({
    cwd: worktree.path,
    repoRoot: cwd,
    runId,
    branch: worktree.branch,
    baseRef: baseSha,
    config,
    budgetExceeded: budgetHit,
    budgetSnapshot,
    approvalBlocked,
    provenance,
    trusted: args.trusted,
    provenanceBaseRef: options.baseRef,
    ...(referenceSuite ? { referenceSuite } : {}),
    allowedPaths,
    runReferenceTests: Boolean(referenceSuite) && !budgetHit && !approvalBlocked,
    ...(budgetReason !== undefined ? { budgetReason } : {}),
  });

  writeHandoffReport(cwd, runId, report, config.runLog.dir);
  const formatted = formatHandoffReport(report);
  if (report.passed) log(formatted);
  else error(formatted);

  if (dirty) {
    const summary = worktreeStatusSummary(worktree.path, dirtyIgnore);
    for (const line of dirtyWorktreeInstructions(worktree.path, worktree.branch, summary)) {
      error(line);
    }
    if (budgetHit) {
      if (budgetReport) {
        error(`budget exceeded (${budgetReport.budget}): ${budgetReport.reason}`);
      } else {
        error(`wall-clock budget exceeded (${budget.maxWallClockMs}ms); Pi process killed`);
      }
      return RUN_EXIT.budgetExceeded;
    }
    return RUN_EXIT.dirtyWorktree;
  }

  if (budgetHit) {
    if (budgetReport) {
      error(`budget exceeded (${budgetReport.budget}): ${budgetReport.reason}`);
    } else {
      error(`wall-clock budget exceeded (${budget.maxWallClockMs}ms); Pi process killed`);
    }
    const removedAfterBudget = removeCleanContainedWorktree(cwd, worktree.path, [config.runLog.dir]);
    if (!removedAfterBudget.ok) {
      error(`failed to remove clean worktree: ${removedAfterBudget.error}`);
      error(`worktree left on disk: ${worktree.path}`);
      return RUN_EXIT.dirtyWorktree;
    }
    log(`removed worktree ${worktree.path}`);
    log(`kept local branch ${worktree.branch} (pass --push-branch to push)`);
    return RUN_EXIT.budgetExceeded;
  }

  const handoffReady =
    report.status === "ready" &&
    report.passed &&
    session.code === 0 &&
    !containmentBlocked &&
    !approvalBlocked &&
    !(report.disallowedPaths && report.disallowedPaths.length > 0);
  if (pushBranch && handoffReady) {
    if (!worktree.branch.startsWith("agent/") || worktree.branch !== `agent/${runId}`) {
      error(`refusing to push unexpected branch ${worktree.branch}`);
      return RUN_EXIT.setupError;
    }
    const pushed = pushContainedBranch(cwd, worktree.branch);
    if (!pushed.ok) {
      error(`failed to push ${worktree.branch}: ${pushed.error}`);
      const removed = removeCleanContainedWorktree(cwd, worktree.path, [config.runLog.dir]);
      if (!removed.ok) {
        error(`failed to remove worktree: ${removed.error}`);
      }
      return RUN_EXIT.setupError;
    }
    log(`pushed ${worktree.branch}`);
  } else if (pushBranch && !handoffReady) {
    error(`skipping push of ${worktree.branch}: handoff did not pass`);
    log(`kept local branch ${worktree.branch} (pass --push-branch to push)`);
  } else {
    log(`kept local branch ${worktree.branch} (pass --push-branch to push)`);
  }

  const removed = removeCleanContainedWorktree(cwd, worktree.path, [config.runLog.dir]);
  if (!removed.ok) {
    error(`failed to remove clean worktree: ${removed.error}`);
    error(`worktree left on disk: ${worktree.path}`);
    return RUN_EXIT.dirtyWorktree;
  }
  log(`removed worktree ${worktree.path}`);

  return exitForReport(report, session.code, containmentBlocked, approvalBlocked);
}

export function run(args: string[]): void {
  runContained(args)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
      process.exitCode = RUN_EXIT.setupError;
    });
}

const isDirect =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("cli/run.ts") || process.argv[1].endsWith("cli/run.js"));

if (isDirect) {
  run(process.argv.slice(2));
}
