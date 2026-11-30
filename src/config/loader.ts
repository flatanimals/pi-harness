/**
 * Config loader for harness.json with validation and defaults.
 */

import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  HarnessConfig,
  HarnessConfigWithDefaults,
  ApprovalConfig,
  ChecksConfig,
  RunLogConfig,
} from "./types.js";
import { validateConfig, type ValidationError } from "./validator.js";

const DEFAULT_CONFIG: HarnessConfigWithDefaults = {
  components: [],
  protectedPaths: [".env", ".git/", "node_modules/"],
  planDir: "docs/plans",
  approval: {
    mode: "required",
    exemptPaths: [],
  },
  checks: {
    maxRetries: 2,
    defaultTimeout: 300_000, // 5 minutes
    runOn: "settle",
  },
  runLog: {
    enabled: true,
    dir: ".pi/runs",
  },
};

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

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      success: false,
      error: `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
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
    configPath: resolve(configPath),
  };
}

function applyDefaults(userConfig: HarnessConfig): HarnessConfigWithDefaults {
  const approval: Required<ApprovalConfig> = {
    mode: userConfig.approval?.mode ?? DEFAULT_CONFIG.approval.mode,
    exemptPaths: userConfig.approval?.exemptPaths ?? [],
  };

  if (userConfig.planDir && !approval.exemptPaths.includes(`${userConfig.planDir}/**`)) {
    approval.exemptPaths = [...approval.exemptPaths, `${userConfig.planDir}/**`];
  }

  const checks: Required<ChecksConfig> = {
    maxRetries: userConfig.checks?.maxRetries ?? DEFAULT_CONFIG.checks.maxRetries,
    defaultTimeout: userConfig.checks?.defaultTimeout ?? DEFAULT_CONFIG.checks.defaultTimeout,
    runOn: userConfig.checks?.runOn ?? DEFAULT_CONFIG.checks.runOn,
  };

  const runLog: Required<RunLogConfig> = {
    enabled: userConfig.runLog?.enabled ?? DEFAULT_CONFIG.runLog.enabled,
    dir: userConfig.runLog?.dir ?? DEFAULT_CONFIG.runLog.dir,
  };

  const protectedPaths = [
    ...DEFAULT_CONFIG.protectedPaths,
    ...(userConfig.protectedPaths ?? []),
  ];

  return {
    components: userConfig.components ?? [],
    protectedPaths: [...new Set(protectedPaths)],
    planDir: userConfig.planDir ?? DEFAULT_CONFIG.planDir,
    approval,
    checks,
    runLog,
  };
}

let cachedConfig: HarnessConfigWithDefaults | null = null;
let cachedConfigPath: string | null = null;

export function getConfig(startDir: string): HarnessConfigWithDefaults {
  if (cachedConfig) return cachedConfig;

  const result = loadConfig(startDir);
  if (!result.success) {
    console.warn(`[pi-harness] ${result.error}`);
    if (result.details) {
      for (const err of result.details) {
        console.warn(`  - ${err.path}: ${err.message}`);
      }
    }
    cachedConfig = DEFAULT_CONFIG;
    return DEFAULT_CONFIG;
  }

  cachedConfig = result.config;
  cachedConfigPath = result.configPath;
  return result.config;
}

export function clearConfigCache(): void {
  cachedConfig = null;
  cachedConfigPath = null;
}

export function getCachedConfigPath(): string | null {
  return cachedConfigPath;
}
