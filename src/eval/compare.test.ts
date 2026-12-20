import { describe, it, expect } from "vitest";
import {
  aggregateByModel,
  formatComparisonTable,
  shouldIncludeComparison,
  withComparison,
} from "./compare.js";
import type { CaseResult, EvalSummary } from "./types.js";

function caseResult(partial: Partial<CaseResult> & { id: string; passed: boolean }): CaseResult {
  const { artifacts: partialArtifacts, ...rest } = partial;
  const artifacts = partialArtifacts ?? {
    durationMs: partial.durationMs ?? 100,
    blocks: [],
    checkResults: [],
  };
  return {
    durationMs: partial.durationMs ?? 100,
    graders: partial.graders ?? [],
    artifacts,
    ...rest,
  };
}

describe("shouldIncludeComparison", () => {
  it("is false for single-model single-trial", () => {
    expect(shouldIncludeComparison({ models: ["m1"], trials: 1 })).toBe(false);
    expect(shouldIncludeComparison({ models: [], trials: 1 })).toBe(false);
  });

  it("is true for multi-model or multi-trial", () => {
    expect(shouldIncludeComparison({ models: ["a", "b"], trials: 1 })).toBe(true);
    expect(shouldIncludeComparison({ models: ["a"], trials: 2 })).toBe(true);
  });
});

describe("aggregateByModel", () => {
  it("aggregates pass rate, rubric mean, tokens, cost, and duration", () => {
    const cases: CaseResult[] = [
      caseResult({
        id: "c1",
        model: "fast",
        passed: true,
        durationMs: 100,
        rubric: {
          score: 80,
          maxScore: 100,
          passThreshold: 70,
          passed: true,
          totalWeight: 1,
          earnedWeight: 0.8,
          criteria: [],
        },
        artifacts: {
          durationMs: 100,
          blocks: [],
          checkResults: [],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.01 },
        },
      }),
      caseResult({
        id: "c1",
        model: "fast",
        passed: false,
        durationMs: 200,
        rubric: {
          score: 40,
          maxScore: 100,
          passThreshold: 70,
          passed: false,
          totalWeight: 1,
          earnedWeight: 0.4,
          criteria: [],
        },
        artifacts: {
          durationMs: 200,
          blocks: [],
          checkResults: [],
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, costUsd: 0.02 },
        },
      }),
      caseResult({
        id: "c1",
        model: "slow",
        passed: true,
        durationMs: 500,
        artifacts: {
          durationMs: 500,
          blocks: [],
          checkResults: [],
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.5 },
        },
      }),
    ];

    const aggs = aggregateByModel(cases);
    expect(aggs.map((a) => a.model)).toEqual(["fast", "slow"]);

    const fast = aggs[0]!;
    expect(fast.passed).toBe(1);
    expect(fast.total).toBe(2);
    expect(fast.passRate).toBe(0.5);
    expect(fast.meanRubricScore).toBe(60);
    expect(fast.tokens).toEqual({ input: 30, output: 15, total: 45 });
    expect(fast.costUsd).toBeCloseTo(0.03);
    expect(fast.durationMs.total).toBe(300);
    expect(fast.durationMs.mean).toBe(150);

    const slow = aggs[1]!;
    expect(slow.passRate).toBe(1);
    expect(slow.meanRubricScore).toBeUndefined();
    expect(slow.tokens.total).toBe(150);
  });

  it("labels missing model as (default)", () => {
    const aggs = aggregateByModel([
      caseResult({ id: "x", passed: true, durationMs: 10 }),
    ]);
    expect(aggs[0]?.model).toBe("(default)");
  });
});

describe("formatComparisonTable", () => {
  it("renders readable columns including pass rate and cost", () => {
    const table = formatComparisonTable([
      {
        model: "a",
        passed: 2,
        total: 2,
        passRate: 1,
        meanRubricScore: 90,
        rubricCount: 2,
        tokens: { input: 10, output: 5, total: 15 },
        costUsd: 0.0012,
        hasUsage: true,
        durationMs: { total: 200, mean: 100 },
      },
      {
        model: "b",
        passed: 1,
        total: 2,
        passRate: 0.5,
        rubricCount: 0,
        tokens: { input: 0, output: 0, total: 0 },
        costUsd: 0,
        hasUsage: false,
        durationMs: { total: 400, mean: 200 },
      },
    ]);
    expect(table).toContain("Comparison (by model):");
    expect(table).toContain("a");
    expect(table).toContain("2/2");
    expect(table).toContain("100.0%");
    expect(table).toContain("50.0%");
    expect(table).toContain("0.0012");
  });
});

describe("withComparison", () => {
  it("omits comparison for classic single runs", () => {
    const summary: EvalSummary = {
      configPath: "/x",
      passed: 1,
      failed: 0,
      total: 1,
      cases: [caseResult({ id: "c", passed: true })],
    };
    expect(withComparison(summary, { models: [], trials: 1 }).comparison).toBeUndefined();
  });

  it("attaches aggregates for multi-model", () => {
    const summary: EvalSummary = {
      configPath: "/x",
      passed: 2,
      failed: 0,
      total: 2,
      cases: [
        caseResult({ id: "c", model: "m1", passed: true }),
        caseResult({ id: "c", model: "m2", passed: true }),
      ],
    };
    const next = withComparison(summary, { models: ["m1", "m2"], trials: 1 });
    expect(next.comparison).toHaveLength(2);
  });
});
