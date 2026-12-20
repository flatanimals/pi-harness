import { redactSecrets } from "../../secret-scan/redact.js";
import type { CaseRunArtifacts, EvalGrader, GraderResult } from "../types.js";
import { gradeCommand } from "./command.js";
import { gradeFile } from "./file.js";
import { gradeGitDiff } from "./git-diff.js";
import { gradeHarnessLog } from "./harness-log.js";

export interface GradeAllContext {
  cwd: string;
  artifacts: CaseRunArtifacts;
}

export async function gradeAll(
  graders: EvalGrader[],
  ctx: GradeAllContext
): Promise<GraderResult[]> {
  const results: GraderResult[] = [];
  for (const grader of graders) {
    try {
      switch (grader.type) {
        case "command":
          results.push(await gradeCommand(grader, ctx));
          break;
        case "file":
          results.push(gradeFile(grader, ctx));
          break;
        case "gitDiff":
          results.push(gradeGitDiff(grader, ctx));
          break;
        case "harnessLog":
          results.push(gradeHarnessLog(grader, { artifacts: ctx.artifacts }));
          break;
        default: {
          const _exhaustive: never = grader;
          results.push({
            graderType: "command",
            passed: false,
            reason: redactSecrets(`unknown grader: ${JSON.stringify(_exhaustive)}`),
          });
        }
      }
    } catch (err) {
      results.push({
        graderType: grader.type,
        passed: false,
        reason: redactSecrets(
          `grader error: ${err instanceof Error ? err.message : String(err)}`
        ),
      });
    }
  }
  return results;
}

export { gradeCommand, gradeFile, gradeGitDiff, gradeHarnessLog };
