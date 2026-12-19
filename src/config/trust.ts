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

  // Approval: cannot be turned off or widened
  out.approval.mode = reset("approval.mode", config.approval.mode, defaults.approval.mode);
  out.planDir = reset("planDir", config.planDir, defaults.planDir);
  out.approval.exemptPaths = reset("approval.exemptPaths", config.approval.exemptPaths, defaults.approval.exemptPaths);

  // Secret scan: cannot be disabled, narrowed or allowlisted
  out.secretScan = reset("secretScan", config.secretScan, defaults.secretScan);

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
