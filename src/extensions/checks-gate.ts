/**
 * checks-gate.ts: before the agent settles, run checks for changed components.
 *
 * Config-driven version that:
 * - Snapshots dirty files at agent_start
 * - Maps files changed DURING the run to components
 * - Runs test/lint/typecheck commands for affected components
 * - Sends failures back to the agent for fixing (up to maxRetries)
 *
 * Uses agent_before_settle to intercept before the agent says it's done.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getConfig } from "../config/loader.js";
import { getComponentsWithChecks, matchGlob } from "../utils/component-matcher.js";
import type { Component } from "../config/types.js";

interface CheckResult {
  component: string;
  checkType: "test" | "lint" | "typecheck";
  success: boolean;
  output: string;
}

export default function checksGate(pi: ExtensionAPI): void {
  let retries = 0;
  let baselineFiles = new Set<string>();

  pi.on("agent_start", async (_event, ctx) => {
    retries = 0;
    baselineFiles = await getGitStatus(pi, ctx.cwd);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const config = getConfig(ctx.cwd);

    if (config.checks.runOn === "off") {
      return;
    }

    if (retries >= config.checks.maxRetries) {
      return;
    }

    const currentFiles = await getGitStatus(pi, ctx.cwd);
    const changedDuringRun = [...currentFiles].filter((f) => !baselineFiles.has(f));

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
      const results = await runComponentChecks(pi, ctx.cwd, component, config.checks.defaultTimeout);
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
          content: `Checks are failing (retry ${retries}/${config.checks.maxRetries}). Fix the code, not the tests:\n\n${failures.join("\n\n")}`,
        },
      ],
      continue: true,
    };
  });

  pi.registerCommand("checks-status", {
    description: "Show checks-gate status and retry count",
    handler: async (_args, ctx) => {
      const config = getConfig(ctx.cwd);
      ctx.ui.notify(
        `Checks gate: ${config.checks.runOn}, retries: ${retries}/${config.checks.maxRetries}`,
        "info"
      );
    },
  });
}

async function getGitStatus(pi: ExtensionAPI, cwd: string): Promise<Set<string>> {
  const result = await pi.exec("git", ["status", "--porcelain=v1", "-z", "-uall"], { cwd });
  const files = new Set<string>();

  if (result.code !== 0) {
    return files;
  }

  const entries = result.stdout.split("\0").filter(Boolean);

  for (const entry of entries) {
    if (entry.length < 4) continue;

    const statusCode = entry.slice(0, 2);
    let filePath = entry.slice(3);

    if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
      const arrowIndex = filePath.indexOf(" -> ");
      if (arrowIndex !== -1) {
        filePath = filePath.slice(arrowIndex + 4);
      }
    }

    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = JSON.parse(filePath) as string;
    }

    files.add(filePath);
  }

  return files;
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
    const result = await pi.exec("sh", ["-c", check.cmd.command], { cwd, timeout });

    results.push({
      component: component.name,
      checkType: check.type,
      success: result.code === 0,
      output: result.stdout + result.stderr,
    });
  }

  return results;
}
