/**
 * Trust policy for harness.json.
 *
 * harness.json lives in the repository, so in a project the user has not
 * trusted it is attacker-controlled. In that case it may add protections but
 * not remove them: every setting that would weaken a gate, run a command,
 * write outside the default locations, or send data elsewhere falls back to
 * the built-in default.
 */

import type { HarnessConfigWithDefaults } from "./types.js";

export interface TrustPolicyResult {
  config: HarnessConfigWithDefaults;
  /** Dotted names of the settings that were ignored (empty when nothing changed). */
  ignored: string[];
}

/**
 * Return `config` with weakening settings replaced by `defaults`.
 * Kept: protectedPaths (additive), component paths, checks tuning,
 * runLog.enabled and non-exporting usage options.
 */
export function restrictUntrustedConfig(
  config: HarnessConfigWithDefaults,
  defaults: HarnessConfigWithDefaults
): TrustPolicyResult {
  const ignored: string[] = [];
  const out = structuredClone(config);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  const reset = <T>(name: string, current: T, fallback: T): T => {
    if (!same(current, fallback)) ignored.push(name);
    return structuredClone(fallback);
  };

  // Approval: cannot be turned off, widened, or switched to contained autonomy
  out.approval.mode = reset("approval.mode", config.approval.mode, defaults.approval.mode);
  out.planDir = reset("planDir", config.planDir, defaults.planDir);
  out.approval.exemptPaths = reset("approval.exemptPaths", config.approval.exemptPaths, defaults.approval.exemptPaths);

  // Secret scan: cannot be disabled, narrowed or allowlisted
  out.secretScan = reset("secretScan", config.secretScan, defaults.secretScan);

  // Ref-guard: cannot be turned off. Merge/publish fences stay on.
  out.refGuard.enabled = reset("refGuard.enabled", config.refGuard.enabled, defaults.refGuard.enabled);
  out.containment.blockMerge = reset(
    "containment.blockMerge",
    config.containment.blockMerge,
    defaults.containment.blockMerge
  );
  out.containment.blockPublish = reset(
    "containment.blockPublish",
    config.containment.blockPublish,
    defaults.containment.blockPublish
  );
  // Handoff: cannot skip required checks or enable an automatic branch push
  out.handoff.requireChecks = reset(
    "handoff.requireChecks",
    config.handoff.requireChecks,
    defaults.handoff.requireChecks
  );
  out.handoff.pushBranch = reset(
    "handoff.pushBranch",
    config.handoff.pushBranch,
    defaults.handoff.pushBranch
  );
  // Untrusted repos cannot raise or disable budgets, or run eval graders
  out.budget = structuredClone(defaults.budget);
  if (!same(config.budget.maxCostUsd, defaults.budget.maxCostUsd)) ignored.push("budget.maxCostUsd");
  if (!same(config.budget.maxTurns, defaults.budget.maxTurns)) ignored.push("budget.maxTurns");
  if (!same(config.budget.maxWallClockMs, defaults.budget.maxWallClockMs)) ignored.push("budget.maxWallClockMs");
  if (!same(config.budget.maxToolRetries, defaults.budget.maxToolRetries)) ignored.push("budget.maxToolRetries");
  out.handoff.requireEval = reset(
    "handoff.requireEval",
    config.handoff.requireEval,
    false
  );
  // Untrusted repos cannot inject, widen, or disable operator reference tests
  if (config.handoff.referenceTests !== undefined) {
    ignored.push("handoff.referenceTests");
  }
  delete out.handoff.referenceTests;

  // Protected refs may grow, never shrink below the defaults
  const protectedRefs = [...new Set([...defaults.containment.protectedRefs, ...config.containment.protectedRefs])];
  if (JSON.stringify(protectedRefs) !== JSON.stringify(config.containment.protectedRefs)) {
    ignored.push("containment.protectedRefs");
  }
  out.containment.protectedRefs = protectedRefs;
  out.containment.allowedCommands = reset(
    "containment.allowedCommands",
    config.containment.allowedCommands,
    defaults.containment.allowedCommands
  );
  // Untrusted repos cannot inherit the host env or widen the child allowlist
  out.containment.env = reset("containment.env", config.containment.env, defaults.containment.env);

  // Commands from the repo would run via sh -c and skip approval
  let strippedCommands = false;
  out.components = config.components.map(({ test, lint, typecheck, eval: evalCmd, ...rest }) => {
    if (test || lint || typecheck || evalCmd) strippedCommands = true;
    return rest;
  });
  if (strippedCommands) ignored.push("components[].test/lint/typecheck/eval");

  // No writes to arbitrary paths, no data sent to arbitrary endpoints
  out.runLog.dir = reset("runLog.dir", config.runLog.dir, defaults.runLog.dir);
  out.usage.prometheusTextfile = reset("usage.prometheusTextfile", config.usage.prometheusTextfile, defaults.usage.prometheusTextfile);
  out.usage.otel = reset("usage.otel", config.usage.otel, defaults.usage.otel);

  return { config: out, ignored };
}
