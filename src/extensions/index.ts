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

export default function piHarness(pi: ExtensionAPI): void {
  approvalGate(pi);
  protectedPaths(pi);
  checksGate(pi);
  runLog(pi);
  secretScan(pi);
  usageMeter(pi);
}

export { approvalGate, protectedPaths, checksGate, runLog, secretScan, usageMeter };
