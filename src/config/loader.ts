/**
 * Config loader for harness.json with validation and defaults.
 */

import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  HarnessConfig,
  HarnessConfigWithDefaults,
  ApprovalConfig,
  ChecksConfig,
  RunLogConfig,
} from "./types.js";
import { isSafePlanDir, normalizePlanDir, validateConfig, type ValidationError } from "./validator.js";

/** Built-in paths that stay protected even when a project lists its own. */
export const DEFAULT_PROTECTED_PATHS = [
  ".env",
  ".git/",
  "node_modules/",
  ".pi/harness.json",
  "harness.json",
  ".pi/runs/",
] as const;

const DEFAULT_CONFIG: HarnessConfigWithDefaults = {
  components: [],
  protectedPaths: [...DEFAULT_PROTECTED_PATHS],
  planDir: "docs/plans",
  approval: {
    mode: "required",
    exemptPaths: ["docs/plans/**"],
  },
  checks: {
    maxRetries: 2,
    defaultTimeout: 300_000, // 5 minutes
    runOn: "settle",
    strict: false,
  },
  runLog: {
    enabled: true,
    dir: ".pi/runs",
  },
  secretScan: {
    enabled: true,
    scanner: "auto",
    allowlist: {
      paths: [],
      rules: [],
      fingerprints: [],
    },
    blockOn: ["commit", "push", "write"],
  },
  usage: {
    enabled: true,
    jsonl: true,
    summary: true,
    otel: {
      enabled: false,
      endpoint: "",
    },
    prometheusTextfile: "",
    extraToolLabels: [],
  },
  refGuard: {
    enabled: true,
  },
  containment: {
    protectedRefs: ["main", "master", "release/*"],
    allowedCommands: [],
    blockMerge: true,
    blockPublish: true,
    env: {
      mode: "allowlist",
      allow: [],
    },
  },
  budget: {},
  handoff: {
    requireChecks: true,
    requireEval: false,
    evalCaseIds: [],
    evalTags: [],
    pushBranch: false,
  },
};

/** A fresh copy of the built-in defaults (used when no config is present). */
export function getDefaultConfig(): HarnessConfigWithDefaults {
  return structuredClone(DEFAULT_CONFIG);
}

/** Union of the built-in protected paths and any project-supplied patterns. */
export function mergeProtectedPaths(userPaths: string[] | undefined): string[] {
  return [...new Set([...DEFAULT_PROTECTED_PATHS, ...(userPaths ?? [])])];
}

export interface LoadResult {
  success: true;
  config: HarnessConfigWithDefaults;
  configPath: string;
}

export interface LoadError {
  success: false;
  error: string;
  details?: ValidationError[];
}

export type LoadConfigResult = LoadResult | LoadError;

export function findConfigPath(startDir: string): string | null {
  const candidates = [
    join(startDir, ".pi", "harness.json"),
    join(startDir, "harness.json"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadConfig(startDir: string): LoadConfigResult {
  const configPath = findConfigPath(startDir);

  if (!configPath) {
    return {
      success: false,
      error: `No harness.json found in ${startDir}/.pi/ or ${startDir}/`,
    };
  }

  return loadConfigFromPath(configPath);
}

export function loadConfigFromRaw(raw: string, label: string): LoadConfigResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      success: false,
      error: `Invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const validation = validateConfig(parsed);
  if (!validation.valid) {
    return {
      success: false,
      error: `Invalid harness.json: ${validation.errors.length} error(s)`,
      details: validation.errors,
    };
  }

  const userConfig = parsed as HarnessConfig;
  const config = applyDefaults(userConfig);

  return {
    success: true,
    config,
    configPath: label,
  };
}

export function loadConfigFromPath(configPath: string): LoadConfigResult {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch (err) {
    return {
      success: false,
      error: `Failed to read ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const loaded = loadConfigFromRaw(raw, configPath);
  if (!loaded.success) return loaded;
  return { ...loaded, configPath: resolve(configPath) };
}

function applyDefaults(userConfig: HarnessConfig): HarnessConfigWithDefaults {
  const approval: Required<ApprovalConfig> = {
    mode: userConfig.approval?.mode ?? DEFAULT_CONFIG.approval.mode,
    exemptPaths: userConfig.approval?.exemptPaths ?? [],
  };

  // planDir (explicit or default) is always exempt: plan-first workflow.
  // Invalid values never widen the exemption to the repository root.
  const requestedPlanDir = userConfig.planDir ?? DEFAULT_CONFIG.planDir;
  const planDir = isSafePlanDir(requestedPlanDir)
    ? normalizePlanDir(requestedPlanDir)
    : DEFAULT_CONFIG.planDir;
  const planExempt = `${planDir}/**`;
  if (!approval.exemptPaths.includes(planExempt)) {
    approval.exemptPaths = [...approval.exemptPaths, planExempt];
  }

  const checks: Required<ChecksConfig> = {
    maxRetries: userConfig.checks?.maxRetries ?? DEFAULT_CONFIG.checks.maxRetries,
    defaultTimeout: userConfig.checks?.defaultTimeout ?? DEFAULT_CONFIG.checks.defaultTimeout,
    runOn: userConfig.checks?.runOn ?? DEFAULT_CONFIG.checks.runOn,
    strict: userConfig.checks?.strict ?? DEFAULT_CONFIG.checks.strict,
  };

  const runLog: Required<RunLogConfig> = {
    enabled: userConfig.runLog?.enabled ?? DEFAULT_CONFIG.runLog.enabled,
    dir: userConfig.runLog?.dir ?? DEFAULT_CONFIG.runLog.dir,
  };

  const secretScan: HarnessConfigWithDefaults["secretScan"] = {
    enabled: userConfig.secretScan?.enabled ?? DEFAULT_CONFIG.secretScan.enabled,
    scanner: userConfig.secretScan?.scanner ?? DEFAULT_CONFIG.secretScan.scanner,
    allowlist: {
      paths: userConfig.secretScan?.allowlist?.paths ?? [],
      rules: userConfig.secretScan?.allowlist?.rules ?? [],
      fingerprints: userConfig.secretScan?.allowlist?.fingerprints ?? [],
    },
    blockOn: userConfig.secretScan?.blockOn ?? [...DEFAULT_CONFIG.secretScan.blockOn],
  };

  const usage: HarnessConfigWithDefaults["usage"] = {
    enabled: userConfig.usage?.enabled ?? DEFAULT_CONFIG.usage.enabled,
    jsonl: userConfig.usage?.jsonl ?? DEFAULT_CONFIG.usage.jsonl,
    summary: userConfig.usage?.summary ?? DEFAULT_CONFIG.usage.summary,
    otel: {
      enabled: userConfig.usage?.otel?.enabled ?? DEFAULT_CONFIG.usage.otel.enabled,
      endpoint: userConfig.usage?.otel?.endpoint ?? DEFAULT_CONFIG.usage.otel.endpoint,
    },
    prometheusTextfile:
      userConfig.usage?.prometheusTextfile ?? DEFAULT_CONFIG.usage.prometheusTextfile,
    extraToolLabels: userConfig.usage?.extraToolLabels ?? [],
  };

  // Defaults are always present; a project may add paths but cannot remove them.
  const protectedPaths = mergeProtectedPaths(userConfig.protectedPaths);
  if (runLog.dir !== DEFAULT_CONFIG.runLog.dir) {
    const dir = runLog.dir.replace(/\/+$/, "");
    if (dir) {
      protectedPaths.push(dir, `${dir}/`);
    }
  }

  const budget: HarnessConfigWithDefaults["budget"] = {};
  if (userConfig.budget?.maxCostUsd !== undefined) budget.maxCostUsd = userConfig.budget.maxCostUsd;
  if (userConfig.budget?.maxTurns !== undefined) budget.maxTurns = userConfig.budget.maxTurns;
  if (userConfig.budget?.maxWallClockMs !== undefined) {
    budget.maxWallClockMs = userConfig.budget.maxWallClockMs;
  }
  if (userConfig.budget?.maxToolRetries !== undefined) {
    budget.maxToolRetries = userConfig.budget.maxToolRetries;
  }

  return {
    components: userConfig.components ?? [],
    protectedPaths: [...new Set(protectedPaths)],
    planDir,
    approval,
    checks,
    runLog,
    secretScan,
    usage,
    refGuard: {
      enabled: userConfig.refGuard?.enabled ?? DEFAULT_CONFIG.refGuard.enabled,
    },
    containment: {
      protectedRefs: userConfig.containment?.protectedRefs ?? [...DEFAULT_CONFIG.containment.protectedRefs],
      allowedCommands: userConfig.containment?.allowedCommands ?? [...DEFAULT_CONFIG.containment.allowedCommands],
      blockMerge: userConfig.containment?.blockMerge ?? DEFAULT_CONFIG.containment.blockMerge,
      blockPublish: userConfig.containment?.blockPublish ?? DEFAULT_CONFIG.containment.blockPublish,
      env: {
        mode: userConfig.containment?.env?.mode ?? DEFAULT_CONFIG.containment.env.mode,
        allow: userConfig.containment?.env?.allow ?? [...DEFAULT_CONFIG.containment.env.allow],
      },
    },
    budget,
    handoff: {
      requireChecks: userConfig.handoff?.requireChecks ?? DEFAULT_CONFIG.handoff.requireChecks,
      requireEval: userConfig.handoff?.requireEval ?? DEFAULT_CONFIG.handoff.requireEval,
      evalCaseIds: userConfig.handoff?.evalCaseIds ?? [...DEFAULT_CONFIG.handoff.evalCaseIds],
      evalTags: userConfig.handoff?.evalTags ?? [...DEFAULT_CONFIG.handoff.evalTags],
      pushBranch: userConfig.handoff?.pushBranch ?? DEFAULT_CONFIG.handoff.pushBranch,
      ...(userConfig.handoff?.referenceTests
        ? { referenceTests: structuredClone(userConfig.handoff.referenceTests) }
        : {}),
    },
  };
}

interface CacheEntry {
  /** Resolved config path, or null when using defaults. */
  configPath: string | null;
  /** mtime of the config file when loaded (0 when absent). */
  mtimeMs: number;
  config: HarnessConfigWithDefaults;
}

/** Cached configs keyed by the directory they were loaded for. */
const cache = new Map<string, CacheEntry>();

/** Extra reset hooks (effective-config snapshots) run whenever the cache is cleared. */
const cacheClearHooks = new Set<() => void>();

/** Register a callback invoked by `clearConfigCache` (used by session snapshots). */
export function onConfigCacheCleared(hook: () => void): void {
  cacheClearHooks.add(hook);
}

function configStamp(startDir: string): { configPath: string | null; mtimeMs: number } {
  const configPath = findConfigPath(startDir);
  if (!configPath) return { configPath: null, mtimeMs: 0 };
  try {
    return { configPath: resolve(configPath), mtimeMs: statSync(configPath).mtimeMs };
  } catch {
    return { configPath: null, mtimeMs: 0 };
  }
}

/**
 * Load the config for `startDir`, cached per directory. The cache is
 * invalidated automatically when harness.json appears, disappears, or changes,
 * so callers never need to clear it. Invalid or missing configs fall back to
 * defaults (with a warning for invalid ones).
 */
export function getConfig(startDir: string): HarnessConfigWithDefaults {
  const key = resolve(startDir);
  const stamp = configStamp(key);
  const cached = cache.get(key);
  if (cached && cached.configPath === stamp.configPath && cached.mtimeMs === stamp.mtimeMs) {
    return cached.config;
  }

  let config: HarnessConfigWithDefaults;
  if (!stamp.configPath) {
    config = structuredClone(DEFAULT_CONFIG);
  } else {
    const result = loadConfigFromPath(stamp.configPath);
    if (result.success) {
      config = result.config;
    } else {
      console.warn(`[pi-harness] ${result.error}`);
      for (const err of result.details ?? []) {
        console.warn(`  - ${err.path}: ${err.message}`);
      }
      config = structuredClone(DEFAULT_CONFIG);
    }
  }

  cache.set(key, { ...stamp, config });
  return config;
}

/** Path of the harness.json that applies to `startDir`, or null for defaults. */
export function getConfigPath(startDir: string): string | null {
  return configStamp(resolve(startDir)).configPath;
}

/** Drop all cached configs and session snapshots (tests; also used between eval cases). */
export function clearConfigCache(): void {
  cache.clear();
  for (const hook of cacheClearHooks) hook();
}
