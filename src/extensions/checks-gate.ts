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
import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../secret-scan/redact.js";
import { getEffectiveConfig } from "./effective-config.js";
import { isSafePlanDir, normalizePlanDir } from "../config/validator.js";
import { getComponentsWithChecks, matchGlob } from "../utils/component-matcher.js";
import type { Component, HarnessConfigWithDefaults } from "../config/types.js";
import { GIT_STATUS_ARGS, parsePorcelainZ } from "../utils/git-status.js";
import { HARNESS_EVENTS, type CheckEvent } from "./events.js";
import { onTaskStart } from "./lifecycle.js";
import { rewriteLintCommand } from "../utils/strict-lint.js";
import { isBudgetExceeded } from "./budget-gate.js";
import { spawnChildEnv } from "../run/child-env.js";

export interface CheckResult {
  component: string;
  checkType: "test" | "lint" | "typecheck" | "eval";
  success: boolean;
  output: string;
}

export interface LastChecksPass {
  fingerprint: string;
  results: CheckResult[];
  ran: boolean;
}

let lastChecksPass: LastChecksPass | null = null;
let checksContinueRequested = false;

/** Last checks-gate pass recorded in this process, if any. */
export function getLastChecksPass(): LastChecksPass | null {
  return lastChecksPass
    ? { fingerprint: lastChecksPass.fingerprint, results: [...lastChecksPass.results], ran: lastChecksPass.ran }
    : null;
}

/** True when the most recent checks-gate settle asked the agent to continue. */
export function checksRequestedContinue(): boolean {
  return checksContinueRequested;
}

/** Reset recorded checks-gate state (tests and new tasks). */
export function resetChecksState(): void {
  lastChecksPass = null;
  checksContinueRequested = false;
}

function recordChecksPass(fingerprint: string, results: CheckResult[], ran: boolean): void {
  lastChecksPass = { fingerprint, results: [...results], ran };
}

function ignoredFingerprintPath(file: string, ignorePrefixes: string[]): boolean {
  const normalized = file.replace(/^\.\//, "");
  return ignorePrefixes.some((prefix) => {
    const p = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
    return normalized === p || normalized.startsWith(`${p}/`);
  });
}

/**
 * Content fingerprint of the working tree: HEAD plus dirty-file hashes.
 * A later commit or edit changes the fingerprint and makes a recorded pass stale.
 * Run-log / handoff artifacts under `ignorePrefixes` are excluded so writing
 * them does not invalidate a recorded pass.
 */
export function computeWorktreeFingerprint(cwd: string, ignorePrefixes: string[] = [".pi/runs"]): string {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8", env: spawnChildEnv() });
  const status = spawnSync("git", GIT_STATUS_ARGS, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  const files = (status.status === 0 ? parsePorcelainZ(status.stdout ?? "") : []).filter(
    (file) => !ignoredFingerprintPath(file, ignorePrefixes)
  );
  const parts = [`head:${(head.stdout ?? "").trim()}`];
  for (const file of [...files].sort()) {
    parts.push(`${file}:${hashFile(resolve(cwd, file))}`);
  }
  return createHash("sha1").update(parts.join("\n")).digest("hex");
}

export default function checksGate(pi: ExtensionAPI): void {
  let retries = 0;
  let baseline = new Map<string, string>();

  // Retry budget and baseline span the whole task: each failing check
  // requests a continuation, which starts a new low-level run
  onTaskStart(pi, async (_event, ctx) => {
    retries = 0;
    resetChecksState();
    baseline = await snapshotDirtyFiles(pi, ctx.cwd);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);
    checksContinueRequested = false;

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
      recordChecksPass(computeWorktreeFingerprint(ctx.cwd, [config.runLog.dir]), [], false);
      return;
    }

    const components = getComponentsWithChecks(codeFiles, config);

    if (components.length === 0) {
      recordChecksPass(computeWorktreeFingerprint(ctx.cwd, [config.runLog.dir]), [], false);
      return;
    }

    const failures: string[] = [];
    const ranResults: CheckResult[] = [];

    for (const component of components) {
      const results = await runComponentChecks(pi, ctx.cwd, component, config.checks.defaultTimeout, config.checks.strict);
      for (const result of results) {
        ranResults.push(result);
        const payload: CheckEvent = { component: result.component, checkType: result.checkType, success: result.success };
        pi.events.emit(HARNESS_EVENTS.check, payload);
        if (!result.success) {
          failures.push(redactSecrets(`${result.component} ${result.checkType} failed:\n${result.output.slice(-3000)}`));
        }
      }
    }

    recordChecksPass(computeWorktreeFingerprint(ctx.cwd, [config.runLog.dir]), ranResults, true);

    if (failures.length === 0) {
      return;
    }

    retries++;
    const willContinue = retries <= config.checks.maxRetries;
    checksContinueRequested = willContinue;
    if (!willContinue) {
      return;
    }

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
async function snapshotDirtyFiles(_pi: ExtensionAPI, cwd: string): Promise<Map<string, string>> {
  const result = spawnSync("git", GIT_STATUS_ARGS, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  const files = result.status === 0 ? parsePorcelainZ(result.stdout ?? "") : [];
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
  if (!isSafePlanDir(planDir)) return false;
  const normalizedFile = file.startsWith("./") ? file.slice(2) : file;
  const normalizedPlanDir = normalizePlanDir(planDir);
  if (!normalizedPlanDir) return false;

  if (matchGlob(normalizedFile, `${normalizedPlanDir}/**`)) {
    return true;
  }

  return normalizedFile.startsWith(normalizedPlanDir + "/");
}

async function runComponentChecks(
  _pi: ExtensionAPI,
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
    const ran = spawnSync("sh", ["-c", command], {
      cwd,
      encoding: "utf-8",
      timeout,
      env: spawnChildEnv(),
    });

    results.push({
      component: component.name,
      checkType: check.type,
      success: (ran.status ?? 1) === 0,
      output: `${ran.stdout ?? ""}${ran.stderr ?? ""}`,
    });
  }

  return results;
}

/**
 * Fallback check runner for handoff when checks-gate did not run or the tree
 * is stale. Uses the same component mapping and commands as the settle gate.
 */
export function runChecksSync(
  cwd: string,
  config: HarnessConfigWithDefaults,
  files: string[]
): CheckResult[] {
  const codeFiles = files.filter((f) => !isInPlanDir(f, config.planDir));
  const components = getComponentsWithChecks(codeFiles, config);
  const results: CheckResult[] = [];

  for (const component of components) {
    const checks = [
      { type: "test" as const, cmd: component.test },
      { type: "lint" as const, cmd: component.lint },
      { type: "typecheck" as const, cmd: component.typecheck },
      { type: "eval" as const, cmd: component.eval },
    ];
    for (const check of checks) {
      if (!check.cmd) continue;
      const timeout = check.cmd.timeout ?? config.checks.defaultTimeout;
      const command =
        config.checks.strict && check.type === "lint"
          ? rewriteLintCommand(check.cmd.command, cwd).command
          : check.cmd.command;
      const ran = spawnSync("sh", ["-c", command], {
        cwd,
        encoding: "utf-8",
        timeout,
        env: spawnChildEnv(),
      });
      results.push({
        component: component.name,
        checkType: check.type,
        success: (ran.status ?? 1) === 0,
        output: `${ran.stdout ?? ""}${ran.stderr ?? ""}`,
      });
    }
  }

  recordChecksPass(computeWorktreeFingerprint(cwd, [config.runLog.dir]), results, results.length > 0);
  return results;
}

/** Files changed versus `baseRef`, plus dirty working-tree paths. */
export function changedFilesSince(cwd: string, baseRef: string): string[] {
  const names = new Set<string>();
  const diff = spawnSync("git", ["diff", "--name-only", baseRef], {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv(),
  });
  if (diff.status === 0) {
    for (const line of (diff.stdout ?? "").split("\n")) {
      if (line.trim()) names.add(line.trim());
    }
  }
  const status = spawnSync("git", GIT_STATUS_ARGS, { cwd, encoding: "utf-8", env: spawnChildEnv() });
  if (status.status === 0) {
    for (const file of parsePorcelainZ(status.stdout ?? "")) names.add(file);
  }
  return [...names];
}
