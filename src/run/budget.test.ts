import { describe, it, expect } from "vitest";
import {
  LAUNCHER_BUDGET_DEFAULTS,
  budgetEnvOverlay,
  parseWallClockDuration,
  resolveBudget,
  resolveSessionBudget,
} from "./budget.js";

describe("resolveBudget", () => {
  it("applies launcher defaults when CLI and config omit fields", () => {
    expect(resolveBudget({}, undefined)).toEqual({ ...LAUNCHER_BUDGET_DEFAULTS });
  });

  it("uses harness.json when CLI omits a field", () => {
    expect(resolveBudget({}, { maxCostUsd: 2, maxTurns: 10, maxWallClockMs: 1000 })).toEqual({
      maxCostUsd: 2,
      maxTurns: 10,
      maxWallClockMs: 1000,
    });
  });

  it("lets CLI flags override harness.json", () => {
    expect(
      resolveBudget(
        { maxCostUsd: 1, maxTurns: 3, maxWallClockMs: 500 },
        { maxCostUsd: 9, maxTurns: 40, maxWallClockMs: 9000 }
      )
    ).toEqual({ maxCostUsd: 1, maxTurns: 3, maxWallClockMs: 500 });
  });

  it("fills omitted fields independently", () => {
    expect(resolveBudget({ maxTurns: 7 }, { maxCostUsd: 2 })).toEqual({
      maxCostUsd: 2,
      maxTurns: 7,
      maxWallClockMs: LAUNCHER_BUDGET_DEFAULTS.maxWallClockMs,
    });
  });
});

describe("parseWallClockDuration", () => {
  it.each([
    ["1500", 1500],
    ["2s", 2000],
    ["1m", 60_000],
    ["1h", 3_600_000],
    ["250ms", 250],
  ])("parses %s", (raw, expected) => {
    expect(parseWallClockDuration(raw)).toBe(expected);
  });

  it("rejects invalid durations", () => {
    expect(() => parseWallClockDuration("nope")).toThrow(/duration/);
    expect(() => parseWallClockDuration("0")).toThrow(/positive/);
  });
});

describe("budgetEnvOverlay", () => {
  it("stamps resolved values for later slices", () => {
    expect(budgetEnvOverlay({ maxCostUsd: 5, maxTurns: 50, maxWallClockMs: 1800000 })).toEqual({
      PI_HARNESS_MAX_COST_USD: "5",
      PI_HARNESS_MAX_TURNS: "50",
      PI_HARNESS_MAX_WALL_CLOCK_MS: "1800000",
    });
  });
});

describe("resolveSessionBudget", () => {
  it("leaves interactive sessions unlimited when budgets are omitted", () => {
    expect(resolveSessionBudget(undefined, {})).toEqual({});
    expect(resolveSessionBudget({}, {})).toEqual({});
  });

  it("uses harness.json when the launcher overlay is absent", () => {
    expect(
      resolveSessionBudget({ maxCostUsd: 2, maxTurns: 10, maxWallClockMs: 1000, maxToolRetries: 1 }, {})
    ).toEqual({ maxCostUsd: 2, maxTurns: 10, maxWallClockMs: 1000, maxToolRetries: 1 });
  });

  it("lets the launcher env overlay override harness.json", () => {
    expect(
      resolveSessionBudget(
        { maxCostUsd: 9, maxTurns: 40, maxWallClockMs: 9000, maxToolRetries: 3 },
        {
          PI_HARNESS_CONTAINED: "1",
          PI_HARNESS_MAX_COST_USD: "1",
          PI_HARNESS_MAX_TURNS: "3",
          PI_HARNESS_MAX_WALL_CLOCK_MS: "500",
        }
      )
    ).toEqual({ maxCostUsd: 1, maxTurns: 3, maxWallClockMs: 500, maxToolRetries: 3 });
  });

  it("never leaves contained cost/turns/wall-clock unlimited", () => {
    expect(resolveSessionBudget(undefined, { PI_HARNESS_CONTAINED: "1" })).toEqual({
      ...LAUNCHER_BUDGET_DEFAULTS,
    });
  });
});
