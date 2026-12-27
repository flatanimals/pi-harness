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

export type ApprovalMode = "required" | "contained" | "off";

export interface ApprovalConfig {
  mode: ApprovalMode;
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

export interface RefGuardConfig {
  /** Default true. Headless sessions only. Ignored (forced on) in untrusted projects and eval security. */
  enabled?: boolean;
}

export type ChildEnvMode = "allowlist" | "inherit";

/**
 * Child-process environment policy for `pi-harness run`.
 * Default `mode` is fail-closed `"allowlist"`. `"inherit"` copies the host env.
 */
export interface ChildEnvConfig {
  mode?: ChildEnvMode;
  /** Extra host env names passed when `mode` is `"allowlist"`. */
  allow?: string[];
}

export interface ContainmentConfig {
  /** Default ["main", "master", "release/*"]. */
  protectedRefs?: string[];
  /** Extra bash allowlist patterns used only while contained mode is active. */
  allowedCommands?: string[];
  /** Default true. */
  blockMerge?: boolean;
  /** Default true. */
  blockPublish?: boolean;
  /** Child-process env policy for `pi-harness run`. Default allowlist. */
  env?: ChildEnvConfig;
}

/** Hard budget caps. Interactive sessions may omit fields (unlimited). */
export interface BudgetConfig {
  maxCostUsd?: number;
  maxTurns?: number;
  maxWallClockMs?: number;
  /** Per-tool retry cap, distinct from checks.maxRetries. */
  maxToolRetries?: number;
}

/** Launcher-owned reference tests. Frozen at startup; never trusted from the worktree. */
export interface ReferenceTestsConfig {
  /** Directory of overlay files. Relative paths are preserved in the verification tree. */
  dir?: string;
  /** Map of verification-tree destination path to source file path. */
  files?: Record<string, string>;
  commands: CheckCommand[];
}

/** Contained-run handoff policy. `requireEval` stays off unless tags or case ids are set. */
export interface HandoffConfig {
  /** Default true. */
  requireChecks?: boolean;
  /** Default false. When true, `evalTags` and/or `evalCaseIds` are required. */
  requireEval?: boolean;
  evalCaseIds?: string[];
  evalTags?: string[];
  pushBranch?: boolean;
  /** Immutable post-run tests. Untrusted repos cannot set or override this. */
  referenceTests?: ReferenceTestsConfig;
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
  refGuard?: RefGuardConfig;
  containment?: ContainmentConfig;
  budget?: BudgetConfig;
  handoff?: HandoffConfig;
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
  refGuard: {
    enabled: boolean;
  };
  containment: {
    protectedRefs: string[];
    allowedCommands: string[];
    blockMerge: boolean;
    blockPublish: boolean;
    env: {
      mode: ChildEnvMode;
      allow: string[];
    };
  };
  budget: {
    maxCostUsd?: number;
    maxTurns?: number;
    maxWallClockMs?: number;
    maxToolRetries?: number;
  };
  handoff: {
    requireChecks: boolean;
    requireEval: boolean;
    evalCaseIds: string[];
    evalTags: string[];
    pushBranch: boolean;
    referenceTests?: ReferenceTestsConfig;
  };
}
