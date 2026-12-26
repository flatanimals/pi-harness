/**
 * checks-gate.ts: before the agent settles, run checks for changed components.
 *
 * Config-driven version that:
 * - Snapshots dirty files (path + content hash) at agent_start
 * - Maps files changed DURING the run to components (new dirty files, and
 *   already-dirty files whose content changed)
 * - Runs test/lint/typecheck/eval commands for affected components
 * - Sends failures back to the agent for fixing (up to maxRetries), with
 *   secrets redacted from the output
 *
 * SECURITY: check commands come from harness.json and run via `sh -c`.
 * In a project Pi reports as untrusted they are stripped by the trust
 * policy (config/trust.ts), including optional `components[].eval`, so
 * nothing runs and the user is warned once.
 *
 * Uses agent_before_settle to intercept before the agent says it's done.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../secret-scan/redact.js";
import { getEffectiveConfig } from "./effective-config.js";
import { getComponentsWithChecks, matchGlob } from "../utils/component-matcher.js";
import type { Component } from "../config/types.js";
import { GIT_STATUS_ARGS, parsePorcelainZ } from "../utils/git-status.js";
import { HARNESS_EVENTS, type CheckEvent } from "./events.js";
import { onTaskStart } from "./lifecycle.js";
import { rewriteLintCommand } from "../utils/strict-lint.js";
import { isBudgetExceeded } from "./budget-gate.js";

interface CheckResult {
  component: string;
  checkType: "test" | "lint" | "typecheck" | "eval";
  success: boolean;
  output: string;
}

export default function checksGate(pi: ExtensionAPI): void {
  let retries = 0;
  let baseline = new Map<string, string>();

  // Retry budget and baseline span the whole task: each failing check
  // requests a continuation, which starts a new low-level run
  onTaskStart(pi, async (_event, ctx) => {
    retries = 0;
    baseline = await snapshotDirtyFiles(pi, ctx.cwd);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);

    if (config.checks.runOn === "off") {
      return;
    }

    // A budget trip ends the task; do not spend another checks retry.
    if (isBudgetExceeded()) {
      return;
    }

    if (retries >= config.checks.maxRetries) {
      return;
    }

    const current = await snapshotDirtyFiles(pi, ctx.cwd);
    const changedDuringRun = [...current].filter(([f, hash]) => baseline.get(f) !== hash).map(([f]) => f);

    const codeFiles = changedDuringRun.filter((f) => !isInPlanDir(f, config.planDir));

    if (codeFiles.length === 0) {
      return;
    }

    const components = getComponentsWithChecks(codeFiles, config);

    if (components.length === 0) {
      return;
    }

    const failures: string[] = [];

    for (const component of components) {
      const results = await runComponentChecks(pi, ctx.cwd, component, config.checks.defaultTimeout, config.checks.strict);
      for (const result of results) {
        const payload: CheckEvent = { component: result.component, checkType: result.checkType, success: result.success };
        pi.events.emit(HARNESS_EVENTS.check, payload);
        if (!result.success) {
          failures.push(redactSecrets(`${result.component} ${result.checkType} failed:\n${result.output.slice(-3000)}`));
        }
      }
    }

    if (failures.length === 0) {
      return;
    }

    retries++;

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: "checks-gate",
          display: true,
          content: `Checks are failing (retry ${retries}/${config.checks.maxRetries}). Fix the code, not the tests:\n\n${failures.join("\n\n")}`,
        },
      ],
      continue: true,
    };
  });

  pi.registerCommand("checks-status", {
    description: "Show checks-gate status and retry count",
    handler: async (_args, ctx) => {
      const config = getEffectiveConfig(ctx);
      ctx.ui.notify(
        `Checks gate: ${config.checks.runOn}, retries: ${retries}/${config.checks.maxRetries}`,
        "info"
      );
    },
  });
}

/** Dirty files (per git status) mapped to a hash of their current content. */
async function snapshotDirtyFiles(pi: ExtensionAPI, cwd: string): Promise<Map<string, string>> {
  const result = await pi.exec("git", GIT_STATUS_ARGS, { cwd });
  const files = result.code === 0 ? parsePorcelainZ(result.stdout) : [];
  return new Map(files.map((f) => [f, hashFile(resolve(cwd, f))]));
}

function hashFile(path: string): string {
  try {
    return createHash("sha1").update(readFileSync(path)).digest("hex");
  } catch {
    return "<missing>";
  }
}

function isInPlanDir(file: string, planDir: string): boolean {
  const normalizedFile = file.startsWith("./") ? file.slice(2) : file;
  const normalizedPlanDir = planDir.startsWith("./") ? planDir.slice(2) : planDir;

  if (matchGlob(normalizedFile, `${normalizedPlanDir}/**`)) {
    return true;
  }

  return normalizedFile.startsWith(normalizedPlanDir + "/");
}

async function runComponentChecks(
  pi: ExtensionAPI,
  cwd: string,
  component: Component,
  defaultTimeout: number,
  strict = false
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  const checks = [
    { type: "test" as const, cmd: component.test },
    { type: "lint" as const, cmd: component.lint },
    { type: "typecheck" as const, cmd: component.typecheck },
    { type: "eval" as const, cmd: component.eval },
  ];

  for (const check of checks) {
    if (!check.cmd) continue;

    const timeout = check.cmd.timeout ?? defaultTimeout;
    // Strict mode is applied here, not in harness.json's commands, so toggling it needs no re-init
    const command =
      strict && check.type === "lint" ? rewriteLintCommand(check.cmd.command, cwd).command : check.cmd.command;
    const result = await pi.exec("sh", ["-c", command], { cwd, timeout });

    results.push({
      component: component.name,
      checkType: check.type,
      success: result.code === 0,
      output: result.stdout + result.stderr,
    });
  }

  return results;
}
