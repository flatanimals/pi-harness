/**
 * Main entry point for pi-harness extensions.
 * Loads all core extensions when the package is installed.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import approvalGate from "./approval-gate.js";
import protectedPaths from "./protected-paths.js";
import checksGate from "./checks-gate.js";
import runLog from "./run-log.js";
import secretScan from "./secret-scan.js";
import usageMeter from "./usage-meter.js";
import refGuard from "./ref-guard.js";
import budgetGate, { registerBudgetSettleFence } from "./budget-gate.js";
import handoffGate from "./handoff-gate.js";

/**
 * Registration order matters: Pi runs tool_call handlers in order and stops
 * at the first block. Hard blocks (protected paths, secrets, refs) go first so
 * the user is never asked to approve a change that would be blocked anyway, and
 * the run's one-time approval is not spent on it.
 */
export default function piHarness(pi: ExtensionAPI): void {
  protectedPaths(pi);
  secretScan(pi);
  refGuard(pi);
  budgetGate(pi);
  approvalGate(pi);
  checksGate(pi);
  handoffGate(pi);
  registerBudgetSettleFence(pi);
  runLog(pi);
  usageMeter(pi);
}

export {
  approvalGate,
  protectedPaths,
  checksGate,
  runLog,
  secretScan,
  usageMeter,
  refGuard,
  budgetGate,
  handoffGate,
};
