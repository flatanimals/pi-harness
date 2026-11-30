/**
 * checks-gate.ts: before the agent settles, run checks for changed components.
 *
 * Config-driven version that:
 * - Maps changed files to components via harness.json
 * - Runs test/lint/typecheck commands for affected components
 * - Sends failures back to the agent for fixing (up to maxRetries)
 *
 * Uses agent_before_settle to intercept before the agent says it's done.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getConfig, clearConfigCache } from "../config/loader.js";
import { getComponentsWithChecks } from "../utils/component-matcher.js";
import type { Component } from "../config/types.js";

interface CheckResult {
  component: string;
  checkType: "test" | "lint" | "typecheck";
  success: boolean;
  output: string;
}

export default function checksGate(pi: ExtensionAPI): void {
  let retries = 0;

  pi.on("agent_start", async () => {
    retries = 0;
    clearConfigCache();
  });

  pi.on("agent_before_settle", async (event) => {
    const config = getConfig(process.cwd());

    if (config.checks.runOn === "off") {
      return;
    }

    if (retries >= config.checks.maxRetries) {
      return;
    }

    const gitResult = await pi.exec("git", ["status", "--porcelain"]);
    const changedFiles = gitResult.stdout
      .split("\n")
      .map((line) => line.slice(3).trim())
      .filter(Boolean);

    const codeFiles = changedFiles.filter((f) => !f.startsWith(config.planDir + "/"));

    if (codeFiles.length === 0) {
      return;
    }

    const components = getComponentsWithChecks(codeFiles, config);

    if (components.length === 0) {
      return;
    }

    const failures: string[] = [];

    for (const component of components) {
      const results = await runComponentChecks(pi, component, config.checks.defaultTimeout);
      for (const result of results) {
        if (!result.success) {
          failures.push(`${result.component} ${result.checkType} failed:\n${result.output.slice(-3000)}`);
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
          content: `Checks are failing. Fix the code, not the tests (don't skip, delete, or loosen them):\n\n${failures.join("\n\n")}`,
        },
      ],
      continue: true,
    };
  });

  pi.registerCommand("checks-status", {
    description: "Show checks-gate status and retry count",
    handler: async (_args, ctx) => {
      const config = getConfig(process.cwd());
      ctx.ui.notify(
        `Checks gate: ${config.checks.runOn}, retries: ${retries}/${config.checks.maxRetries}`,
        "info"
      );
    },
  });
}

async function runComponentChecks(
  pi: ExtensionAPI,
  component: Component,
  defaultTimeout: number
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  const checks = [
    { type: "test" as const, cmd: component.test },
    { type: "lint" as const, cmd: component.lint },
    { type: "typecheck" as const, cmd: component.typecheck },
  ];

  for (const check of checks) {
    if (!check.cmd) continue;

    const timeout = check.cmd.timeout ?? defaultTimeout;
    const result = await pi.exec("sh", ["-c", check.cmd.command], { timeout });

    results.push({
      component: component.name,
      checkType: check.type,
      success: result.code === 0,
      output: result.stdout + result.stderr,
    });
  }

  return results;
}
