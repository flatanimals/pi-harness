/**
 * Type definitions for harness.json configuration.
 * These mirror the JSON Schema in schemas/harness.schema.json.
 */

export interface CheckCommand {
  command: string;
  timeout?: number;
}

export interface Component {
  name: string;
  paths: string[];
  test?: CheckCommand;
  lint?: CheckCommand;
  typecheck?: CheckCommand;
  /** Optional eval command; runs with test/lint/typecheck in checks-gate when set. */
  eval?: CheckCommand;
}

export interface ApprovalConfig {
  mode: "required" | "off";
  exemptPaths?: string[];
}

export interface ChecksConfig {
  maxRetries?: number;
  defaultTimeout?: number;
  runOn?: "settle" | "off";
  /** Lint warnings fail the checks gate (linter flags are added when the check runs). Default false. */
  strict?: boolean;
}

export interface RunLogConfig {
  enabled?: boolean;
  dir?: string;
}

export interface SecretScanConfig {
  enabled?: boolean;
  scanner?: "auto" | "gitleaks" | "builtin";
  allowlist?: {
    paths?: string[];
    rules?: string[];
    fingerprints?: string[];
  };
  blockOn?: Array<"commit" | "push" | "write">;
}

export interface UsageConfig {
  enabled?: boolean;
  jsonl?: boolean;
  summary?: boolean;
  otel?: {
    enabled?: boolean;
    endpoint?: string;
  };
  prometheusTextfile?: string;
  extraToolLabels?: string[];
}

export interface HarnessConfig {
  $schema?: string;
  components?: Component[];
  protectedPaths?: string[];
  planDir?: string;
  approval?: ApprovalConfig;
  checks?: ChecksConfig;
  runLog?: RunLogConfig;
  secretScan?: SecretScanConfig;
  usage?: UsageConfig;
}

export interface HarnessConfigWithDefaults {
  components: Component[];
  protectedPaths: string[];
  planDir: string;
  approval: Required<ApprovalConfig>;
  checks: Required<ChecksConfig>;
  runLog: Required<RunLogConfig>;
  secretScan: {
    enabled: boolean;
    scanner: "auto" | "gitleaks" | "builtin";
    allowlist: {
      paths: string[];
      rules: string[];
      fingerprints: string[];
    };
    blockOn: Array<"commit" | "push" | "write">;
  };
  usage: {
    enabled: boolean;
    jsonl: boolean;
    summary: boolean;
    otel: {
      enabled: boolean;
      endpoint: string;
    };
    prometheusTextfile: string;
    extraToolLabels: string[];
  };
}
