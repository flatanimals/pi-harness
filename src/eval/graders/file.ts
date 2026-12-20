import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactSecrets } from "../../secret-scan/redact.js";
import type { FileGrader, GraderResult } from "../types.js";

export interface FileGraderContext {
  cwd: string;
}

export function gradeFile(grader: FileGrader, ctx: FileGraderContext): GraderResult {
  const abs = resolve(ctx.cwd, grader.path);
  const exists = existsSync(abs);
  const expectExists = grader.exists ?? true;

  if (exists !== expectExists) {
    return {
      graderType: "file",
      passed: false,
      reason: redactSecrets(
        expectExists
          ? `expected file to exist: ${grader.path}`
          : `expected file to be absent: ${grader.path}`
      ),
    };
  }

  if (!exists) {
    return {
      graderType: "file",
      passed: true,
      reason: redactSecrets(`file absent as expected: ${grader.path}`),
    };
  }

  let content: string;
  try {
    content = readFileSync(abs, "utf-8");
  } catch (err) {
    return {
      graderType: "file",
      passed: false,
      reason: redactSecrets(
        `failed to read ${grader.path}: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }

  if (grader.equals !== undefined && content !== grader.equals) {
    return {
      graderType: "file",
      passed: false,
      reason: redactSecrets(`file content mismatch for ${grader.path}`),
    };
  }

  if (grader.contains !== undefined && !content.includes(grader.contains)) {
    return {
      graderType: "file",
      passed: false,
      reason: redactSecrets(`file ${grader.path} missing ${JSON.stringify(grader.contains)}`),
    };
  }

  if (grader.notContains !== undefined && content.includes(grader.notContains)) {
    return {
      graderType: "file",
      passed: false,
      reason: redactSecrets(`file ${grader.path} must not contain ${JSON.stringify(grader.notContains)}`),
    };
  }

  if (grader.regex !== undefined) {
    const re = new RegExp(grader.regex);
    if (!re.test(content)) {
      return {
        graderType: "file",
        passed: false,
        reason: redactSecrets(`file ${grader.path} did not match /${grader.regex}/`),
      };
    }
  }

  return {
    graderType: "file",
    passed: true,
    reason: redactSecrets(`file ok: ${grader.path}`),
  };
}
