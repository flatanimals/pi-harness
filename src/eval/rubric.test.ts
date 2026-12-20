import { describe, it, expect } from "vitest";
import { formatRubricLine, resolveRubric, roundScore, scoreRubric } from "./rubric.js";
import type { EvalGrader, GraderResult } from "./types.js";

const graders: EvalGrader[] = [
  { type: "file", path: "a.ts", exists: true },
  { type: "command", command: "true" },
  { type: "gitDiff", contains: "a.ts" },
];

function results(flags: boolean[]): GraderResult[] {
  return flags.map((passed, i) => ({
    graderType: graders[i]!.type,
    passed,
    reason: passed ? "ok" : "fail",
  }));
}

describe("resolveRubric", () => {
  it("returns empty when neither suite nor case sets a rubric", () => {
    expect(resolveRubric(undefined, undefined)).toEqual({});
  });

  it("uses suite default when case omits rubric", () => {
    expect(resolveRubric(undefined, { passThreshold: 70 })).toEqual({
      passThreshold: 70,
    });
  });

  it("lets case fields override suite defaults", () => {
    expect(
      resolveRubric(
        { passThreshold: 50 },
        { passThreshold: 90, criteria: [{ weight: 2, graderIndex: 0 }] }
      )
    ).toEqual({
      passThreshold: 50,
      criteria: [{ weight: 2, graderIndex: 0 }],
    });
  });
});

describe("scoreRubric", () => {
  it("equal weights + threshold 100 requires all graders to pass", () => {
    const all = scoreRubric(graders, results([true, true, true]), {});
    expect(all.score).toBe(100);
    expect(all.passed).toBe(true);
    expect(all.maxScore).toBe(100);
    expect(all.passThreshold).toBe(100);

    const partial = scoreRubric(graders, results([true, false, true]), {});
    expect(partial.score).toBe(roundScore((2 / 3) * 100));
    expect(partial.passed).toBe(false);
  });

  it("applies per-index weights and passThreshold", () => {
    const scored = scoreRubric(graders, results([true, false, true]), {
      passThreshold: 60,
      criteria: [
        { graderIndex: 0, weight: 2, id: "file-exists" },
        { graderIndex: 1, weight: 1 },
        { graderIndex: 2, weight: 1 },
      ],
    });
    // earned 2+0+1 = 3 of 4 → 75
    expect(scored.score).toBe(75);
    expect(scored.passed).toBe(true);
    expect(scored.criteria[0]?.id).toBe("file-exists");
    expect(scored.criteria[0]?.contribution).toBe(50);
    expect(scored.criteria[1]?.contribution).toBe(0);
  });

  it("applies graderType weights when index is omitted", () => {
    const scored = scoreRubric(graders, results([false, true, true]), {
      passThreshold: 50,
      criteria: [{ graderType: "command", weight: 3 }],
    });
    // weights: file=1, command=3, gitDiff=1 → total 5; earned 0+3+1=4 → 80
    expect(scored.score).toBe(80);
    expect(scored.passed).toBe(true);
    expect(scored.criteria[1]?.weight).toBe(3);
  });

  it("fails when score is below threshold", () => {
    const scored = scoreRubric(graders, results([true, false, false]), {
      passThreshold: 80,
      criteria: [
        { graderIndex: 0, weight: 1 },
        { graderIndex: 1, weight: 1 },
        { graderIndex: 2, weight: 1 },
      ],
    });
    expect(scored.score).toBe(roundScore(100 / 3));
    expect(scored.passed).toBe(false);
  });

  it("formatRubricLine includes score and threshold", () => {
    const scored = scoreRubric(graders, results([true, true, true]), {
      passThreshold: 100,
    });
    expect(formatRubricLine(scored)).toContain("100/100");
    expect(formatRubricLine(scored)).toContain("threshold 100");
  });
});
