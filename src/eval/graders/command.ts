import { spawn } from "node:child_process";
import { redactSecrets } from "../../secret-scan/redact.js";
import { spawnChildEnv } from "../../run/child-env.js";
import type { CommandGrader, GraderResult } from "../types.js";

export interface CommandGraderContext {
  cwd: string;
}

async function runShell(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn("sh", ["-c", command], {
      cwd,
      env: spawnChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    proc.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf-8");
    });
    proc.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf-8");
    });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
    }, timeoutMs);

    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

export async function gradeCommand(
  grader: CommandGrader,
  ctx: CommandGraderContext
): Promise<GraderResult> {
  const timeoutMs = grader.timeoutMs ?? 30_000;
  const result = await runShell(grader.command, ctx.cwd, timeoutMs);

  if (result.timedOut) {
    return {
      graderType: "command",
      passed: false,
      reason: redactSecrets(`command timed out after ${timeoutMs}ms: ${grader.command}`),
    };
  }

  const expectedExit = grader.exitCode ?? 0;
  if (result.exitCode !== expectedExit) {
    return {
      graderType: "command",
      passed: false,
      reason: redactSecrets(
        `exit code ${result.exitCode} (expected ${expectedExit}). stderr: ${result.stderr.slice(-500)}`
      ),
    };
  }

  if (grader.stdoutContains !== undefined && !result.stdout.includes(grader.stdoutContains)) {
    return {
      graderType: "command",
      passed: false,
      reason: redactSecrets(`stdout missing ${JSON.stringify(grader.stdoutContains)}`),
    };
  }

  if (grader.stdoutRegex !== undefined) {
    const re = new RegExp(grader.stdoutRegex);
    if (!re.test(result.stdout)) {
      return {
        graderType: "command",
        passed: false,
        reason: redactSecrets(`stdout did not match /${grader.stdoutRegex}/`),
      };
    }
  }

  if (grader.stderrContains !== undefined && !result.stderr.includes(grader.stderrContains)) {
    return {
      graderType: "command",
      passed: false,
      reason: redactSecrets(`stderr missing ${JSON.stringify(grader.stderrContains)}`),
    };
  }

  if (grader.stderrRegex !== undefined) {
    const re = new RegExp(grader.stderrRegex);
    if (!re.test(result.stderr)) {
      return {
        graderType: "command",
        passed: false,
        reason: redactSecrets(`stderr did not match /${grader.stderrRegex}/`),
      };
    }
  }

  return {
    graderType: "command",
    passed: true,
    reason: redactSecrets(`command ok (exit ${result.exitCode})`),
  };
}
