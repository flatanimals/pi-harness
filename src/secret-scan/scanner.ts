/**
 * Unified scanner factory: gitleaks if available (auto), else builtin.
 */

import type { Scanner, ScannerMode, ScanOptions, SecretFinding } from "./types.js";
import { BuiltinScanner } from "./builtin-scanner.js";
import { GitleaksScanner, detectGitleaks } from "./gitleaks-scanner.js";

let gitleaksAvailable: boolean | undefined;

/** Whether gitleaks is on PATH. Probed once per process (it spawns a subprocess). */
function hasGitleaks(): boolean {
  gitleaksAvailable ??= detectGitleaks();
  return gitleaksAvailable;
}

/** Forget the cached gitleaks probe (tests, or after installing gitleaks). */
export function resetScannerCache(): void {
  gitleaksAvailable = undefined;
}

export function createScanner(mode: ScannerMode = "auto"): Scanner {
  if (mode === "builtin") {
    return new BuiltinScanner();
  }
  if (mode === "gitleaks") {
    if (!hasGitleaks()) {
      throw new Error("gitleaks requested but not found on PATH");
    }
    return new GitleaksScanner();
  }
  // auto
  if (hasGitleaks()) {
    return new GitleaksScanner();
  }
  return new BuiltinScanner();
}

export async function scanContent(
  path: string,
  content: string,
  mode: ScannerMode = "auto",
  options?: ScanOptions
): Promise<{ findings: SecretFinding[]; scanner: string }> {
  const scanner = createScanner(mode);
  const findings = await scanner.scanContent(path, content, options);
  return { findings, scanner: scanner.name };
}

export async function scanDiff(
  diff: string,
  mode: ScannerMode = "auto",
  options?: ScanOptions
): Promise<{ findings: SecretFinding[]; scanner: string }> {
  const scanner = createScanner(mode);
  const findings = await scanner.scanDiff(diff, options);
  return { findings, scanner: scanner.name };
}

export type { Scanner, ScannerMode, ScanOptions, SecretFinding };
