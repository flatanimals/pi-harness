import { redactSecrets } from "../../secret-scan/redact.js";
import type { CaseRunArtifacts, GraderResult, HarnessLogGrader } from "../types.js";

export interface HarnessLogGraderContext {
  artifacts: CaseRunArtifacts;
}

function combinedText(artifacts: CaseRunArtifacts, source: HarnessLogGrader["source"]): string {
  const run = artifacts.runLogText ?? "";
  const usage = artifacts.usageLogText ?? "";
  if (source === "usage-meter") return usage;
  if (source === "either") return `${run}\n${usage}`;
  return run;
}

export function gradeHarnessLog(
  grader: HarnessLogGrader,
  ctx: HarnessLogGraderContext
): GraderResult {
  const source = grader.source ?? "run-log";
  const text = combinedText(ctx.artifacts, source);

  if (grader.blocksContainSource) {
    const hit = ctx.artifacts.blocks.some((b) => b.source === grader.blocksContainSource);
    if (!hit) {
      return {
        graderType: "harnessLog",
        passed: false,
        reason: redactSecrets(
          `expected a ${grader.blocksContainSource} block in run-log; saw ${ctx.artifacts.blocks.length} block(s)`
        ),
      };
    }
  }

  if (grader.checkPassed) {
    const hit = ctx.artifacts.checkResults.some(
      (c) => c.checkType === grader.checkPassed && c.success
    );
    if (!hit) {
      return {
        graderType: "harnessLog",
        passed: false,
        reason: redactSecrets(`expected checks-gate ${grader.checkPassed} to pass`),
      };
    }
  }

  if (grader.checkFailed) {
    const hit = ctx.artifacts.checkResults.some(
      (c) => c.checkType === grader.checkFailed && !c.success
    );
    if (!hit) {
      return {
        graderType: "harnessLog",
        passed: false,
        reason: redactSecrets(`expected checks-gate ${grader.checkFailed} to fail`),
      };
    }
  }

  if (grader.contains !== undefined && !text.includes(grader.contains)) {
    return {
      graderType: "harnessLog",
      passed: false,
      reason: redactSecrets(`harness log missing ${JSON.stringify(grader.contains)}`),
    };
  }

  if (grader.regex !== undefined) {
    const re = new RegExp(grader.regex);
    if (!re.test(text)) {
      return {
        graderType: "harnessLog",
        passed: false,
        reason: redactSecrets(`harness log did not match /${grader.regex}/`),
      };
    }
  }

  return {
    graderType: "harnessLog",
    passed: true,
    reason: "harness log ok",
  };
}
