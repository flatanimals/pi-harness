/**
 * Shared types for the secret-scan gate.
 * Findings never include secret values — only file, line, and rule id.
 */

export interface SecretFinding {
  file: string;
  line: number;
  ruleId: string;
}

export interface ScanOptions {
  allowlist?: {
    paths?: string[];
    rules?: string[];
    fingerprints?: string[];
  };
}

export interface Scanner {
  readonly name: "gitleaks" | "builtin";
  scanContent(path: string, content: string, options?: ScanOptions): Promise<SecretFinding[]>;
  scanDiff(diff: string, options?: ScanOptions): Promise<SecretFinding[]>;
}

export type ScannerMode = "auto" | "gitleaks" | "builtin";

export type SecretScanBlockOn = "commit" | "push" | "write";

export interface SecretScanConfig {
  enabled?: boolean;
  scanner?: ScannerMode;
  allowlist?: {
    paths?: string[];
    rules?: string[];
    fingerprints?: string[];
  };
  blockOn?: SecretScanBlockOn[];
}

export interface SecretScanConfigResolved {
  enabled: boolean;
  scanner: ScannerMode;
  allowlist: {
    paths: string[];
    rules: string[];
    fingerprints: string[];
  };
  blockOn: SecretScanBlockOn[];
}
