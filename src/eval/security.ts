/**
 * Apply eval harnessOverrides while preserving security invariants.
 *
 * Even when a fixture sets `approval.mode: "off"` for headless runs:
 * - secret-scan stays enabled with write/commit/push coverage
 * - default protected paths stay present
 * - allowlists from overrides are stripped (cannot weaken the scan)
 * - ref-guard stays enabled; merge/publish fences stay on
 *
 * Trust policy (`config/trust.ts`) is unchanged: the mock/pi runners still
 * load config through `getEffectiveConfig` / `getConfig`.
 */

import { getDefaultConfig } from "../config/loader.js";
import type { HarnessConfig } from "../config/types.js";
import type { EvalHarnessOverrides } from "./types.js";

const REQUIRED_BLOCK_ON = ["commit", "push", "write"] as const;

/**
 * Merge base harness.json with case overrides, then force-enforce gates that
 * eval fixtures must never disable.
 */
export function applySecureHarnessOverrides(
  base: HarnessConfig,
  overrides: EvalHarnessOverrides | undefined
): HarnessConfig {
  const defaults = getDefaultConfig();
  const merged: HarnessConfig = structuredClone(base);

  if (overrides) {
    if (overrides.components !== undefined) merged.components = structuredClone(overrides.components);
    if (overrides.protectedPaths !== undefined) {
      merged.protectedPaths = structuredClone(overrides.protectedPaths);
    }
    if (overrides.planDir !== undefined) merged.planDir = overrides.planDir;
    if (overrides.approval !== undefined) {
      merged.approval = {
        ...(merged.approval ?? {}),
        ...structuredClone(overrides.approval),
      };
    }
    if (overrides.checks !== undefined) {
      merged.checks = {
        ...(merged.checks ?? {}),
        ...structuredClone(overrides.checks),
      };
    }
    if (overrides.runLog !== undefined) {
      merged.runLog = {
        ...(merged.runLog ?? {}),
        ...structuredClone(overrides.runLog),
      };
    }
    if (overrides.usage !== undefined) {
      merged.usage = {
        ...(merged.usage ?? {}),
        ...structuredClone(overrides.usage),
      };
    }
    if (overrides.secretScan !== undefined) {
      // Accept scanner / shape for typing, but strip weakening fields below.
      merged.secretScan = {
        ...(merged.secretScan ?? {}),
        ...structuredClone(overrides.secretScan),
      };
    }
    if (overrides.refGuard !== undefined) {
      merged.refGuard = {
        ...(merged.refGuard ?? {}),
        ...structuredClone(overrides.refGuard),
      };
    }
    if (overrides.containment !== undefined) {
      merged.containment = {
        ...(merged.containment ?? {}),
        ...structuredClone(overrides.containment),
      };
    }
    if (overrides.handoff !== undefined) {
      merged.handoff = {
        ...(merged.handoff ?? {}),
        ...structuredClone(overrides.handoff),
      };
    }
  }

  // --- Security invariants (never bypassed by eval config / fixtures) ---

  merged.protectedPaths = [
    ...new Set([...defaults.protectedPaths, ...(merged.protectedPaths ?? [])]),
  ];

  const scanner =
    merged.secretScan?.scanner === "gitleaks" ||
    merged.secretScan?.scanner === "builtin" ||
    merged.secretScan?.scanner === "auto"
      ? merged.secretScan.scanner
      : "builtin";

  merged.secretScan = {
    enabled: true,
    scanner,
    allowlist: { paths: [], rules: [], fingerprints: [] },
    blockOn: [...REQUIRED_BLOCK_ON],
  };

  // Keep run-log / usage on so graders can assert gate outcomes.
  merged.runLog = {
    enabled: true,
    dir: merged.runLog?.dir ?? defaults.runLog.dir,
  };
  merged.usage = {
    enabled: true,
    jsonl: true,
    // Summary path also writes the totals JSONL line used by harnessLog graders.
    summary: true,
    otel: { enabled: false },
    ...(merged.usage?.prometheusTextfile !== undefined
      ? { prometheusTextfile: merged.usage.prometheusTextfile }
      : {}),
    ...(merged.usage?.extraToolLabels !== undefined
      ? { extraToolLabels: merged.usage.extraToolLabels }
      : {}),
  };

  merged.refGuard = { enabled: true };
  merged.containment = {
    protectedRefs: [
      ...new Set([
        ...defaults.containment.protectedRefs,
        ...(merged.containment?.protectedRefs ?? []),
      ]),
    ],
    allowedCommands: merged.containment?.allowedCommands ?? [],
    blockMerge: true,
    blockPublish: true,
    env: {
      mode: "allowlist",
      allow: [],
    },
  };

  merged.handoff = {
    ...(merged.handoff ?? {}),
    requireChecks: true,
    pushBranch: false,
  };

  return merged;
}
