/**
 * Resolve the effective contained-run budget.
 * CLI flags override harness.json; omitted fields take launcher defaults.
 */

export const LAUNCHER_BUDGET_DEFAULTS = {
  maxCostUsd: 5,
  maxTurns: 50,
  maxWallClockMs: 1_800_000,
} as const;

export interface ResolvedBudget {
  maxCostUsd: number;
  maxTurns: number;
  maxWallClockMs: number;
}

export interface BudgetOverrides {
  maxCostUsd?: number;
  maxTurns?: number;
  maxWallClockMs?: number;
}

export function resolveBudget(
  cli: BudgetOverrides,
  config: BudgetOverrides | undefined
): ResolvedBudget {
  return {
    maxCostUsd: cli.maxCostUsd ?? config?.maxCostUsd ?? LAUNCHER_BUDGET_DEFAULTS.maxCostUsd,
    maxTurns: cli.maxTurns ?? config?.maxTurns ?? LAUNCHER_BUDGET_DEFAULTS.maxTurns,
    maxWallClockMs:
      cli.maxWallClockMs ?? config?.maxWallClockMs ?? LAUNCHER_BUDGET_DEFAULTS.maxWallClockMs,
  };
}

/** Parse `--max-wall-clock` values: integer ms, or a suffix (`30s`, `5m`, `1h`). */
export function parseWallClockDuration(raw: string): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match) {
    throw new Error(`--max-wall-clock must be a duration (got ${raw})`);
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--max-wall-clock must be a positive duration (got ${raw})`);
  }
  const unit = match[2] ?? "ms";
  const ms =
    unit === "ms" ? value : unit === "s" ? value * 1000 : unit === "m" ? value * 60_000 : value * 3_600_000;
  const rounded = Math.round(ms);
  if (rounded < 1) {
    throw new Error(`--max-wall-clock must be a positive duration (got ${raw})`);
  }
  return rounded;
}

export function budgetEnvOverlay(budget: ResolvedBudget): NodeJS.ProcessEnv {
  return {
    PI_HARNESS_MAX_COST_USD: String(budget.maxCostUsd),
    PI_HARNESS_MAX_TURNS: String(budget.maxTurns),
    PI_HARNESS_MAX_WALL_CLOCK_MS: String(budget.maxWallClockMs),
  };
}
