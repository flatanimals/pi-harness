/**
 * Offline weighted rubric scoring (0–100). No network calls.
 *
 * score = (sum of weights for passed graders / sum of all weights) × 100
 *
 * When no rubric is configured, every grader gets weight 1 and passThreshold
 * defaults to 100 (equivalent to requiring every grader to pass).
 */

import type {
  EvalGrader,
  EvalGraderType,
  EvalRubric,
  GraderResult,
  RubricCriterion,
  RubricCriterionResult,
  RubricScore,
} from "./types.js";

const DEFAULT_PASS_THRESHOLD = 100;
const DEFAULT_WEIGHT = 1;

/** Merge suite defaultRubric with case rubric; case fields win. */
export function resolveRubric(
  caseRubric: EvalRubric | undefined,
  suiteDefault: EvalRubric | undefined
): EvalRubric {
  if (!caseRubric && !suiteDefault) return {};
  if (!caseRubric) return { ...(suiteDefault ?? {}) };
  if (!suiteDefault) return { ...caseRubric };

  const merged: EvalRubric = {};
  const threshold = caseRubric.passThreshold ?? suiteDefault.passThreshold;
  if (threshold !== undefined) merged.passThreshold = threshold;

  const criteria = caseRubric.criteria ?? suiteDefault.criteria;
  if (criteria !== undefined) merged.criteria = criteria;

  return merged;
}

function weightForIndex(
  index: number,
  graderType: EvalGraderType,
  criteria: RubricCriterion[] | undefined
): { weight: number; id?: string } {
  if (!criteria || criteria.length === 0) {
    return { weight: DEFAULT_WEIGHT };
  }

  const byIndex = criteria.find((c) => c.graderIndex === index);
  if (byIndex) {
    const out: { weight: number; id?: string } = { weight: byIndex.weight };
    if (byIndex.id !== undefined) out.id = byIndex.id;
    return out;
  }

  const byType = criteria.find(
    (c) => c.graderIndex === undefined && c.graderType === graderType
  );
  if (byType) {
    const out: { weight: number; id?: string } = { weight: byType.weight };
    if (byType.id !== undefined) out.id = byType.id;
    return out;
  }

  return { weight: DEFAULT_WEIGHT };
}

/** Round to 2 decimal places to keep JSON/CLI stable. */
export function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Compute a deterministic weighted score from grader outcomes.
 * Scale: 0–100. Empty grader list yields score 0 and passed=false.
 */
export function scoreRubric(
  graders: EvalGrader[],
  results: GraderResult[],
  rubric: EvalRubric = {}
): RubricScore {
  const passThreshold = rubric.passThreshold ?? DEFAULT_PASS_THRESHOLD;
  const criteria: RubricCriterionResult[] = [];
  let totalWeight = 0;
  let earnedWeight = 0;

  const count = Math.min(graders.length, results.length);
  for (let i = 0; i < count; i++) {
    const grader = graders[i]!;
    const result = results[i]!;
    const { weight, id } = weightForIndex(i, grader.type, rubric.criteria);
    totalWeight += weight;
    const contribution = result.passed ? weight : 0;
    earnedWeight += contribution;

    const entry: RubricCriterionResult = {
      graderIndex: i,
      graderType: grader.type,
      weight,
      passed: result.passed,
      contribution: roundScore(contribution),
    };
    if (id !== undefined) entry.id = id;
    criteria.push(entry);
  }

  // Convert absolute weight contributions to 0–100 point contributions for display
  if (totalWeight > 0) {
    for (const c of criteria) {
      c.contribution = roundScore((c.passed ? c.weight : 0) / totalWeight * 100);
    }
  }

  const score =
    totalWeight > 0 ? roundScore((earnedWeight / totalWeight) * 100) : 0;
  const passed = totalWeight > 0 && score + Number.EPSILON >= passThreshold;

  return {
    score,
    maxScore: 100,
    passThreshold,
    passed,
    totalWeight: roundScore(totalWeight),
    earnedWeight: roundScore(earnedWeight),
    criteria,
  };
}

/** Format a compact human-readable rubric line. */
export function formatRubricLine(rubric: RubricScore): string {
  const mark = rubric.passed ? "pass" : "fail";
  return `rubric ${rubric.score}/${rubric.maxScore} (threshold ${rubric.passThreshold}, ${mark})`;
}
