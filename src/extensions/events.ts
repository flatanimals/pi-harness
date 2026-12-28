/**
 * Events the harness extensions emit on `pi.events` so run-log (or any other
 * extension) can record what happened without sharing module state.
 */

export const HARNESS_EVENTS = {
  approval: "pi-harness:approval",
  approvalContained: "pi-harness:approval-contained",
  check: "pi-harness:check",
  block: "pi-harness:block",
  budget: "pi-harness:budget-exceeded",
  containment: "pi-harness:containment-blocked",
  handoff: "pi-harness:handoff",
  handoffFailed: "pi-harness:handoff-failed",
} as const;

export interface ApprovalEvent {
  /** The tool call the decision applies to. */
  toolCallId: string;
  tool: string;
  /** File path for write/edit, command for bash. */
  target: string;
  decision: "approved" | "rejected" | "aborted" | "blocked-headless" | "contained";
}

export interface ContainmentBlockedEvent {
  missing: string[];
  tool: string;
  target: string;
  reason: string;
  branch?: string | null;
  linkedWorktree?: boolean;
  env?: {
    contained?: string;
    branch?: string;
    runId?: string;
  };
}

export interface CheckEvent {
  component: string;
  checkType: "test" | "lint" | "typecheck" | "eval";
  success: boolean;
}

export interface BudgetExceededEvent {
  budget: "maxCostUsd" | "maxTurns" | "maxWallClockMs" | "maxToolRetries";
  reason: string;
  totals: {
    costUsd: number;
    turns: number;
    wallClockMs: number;
    toolRetries: Record<string, number>;
  };
}

export interface HandoffEvent {
  status: "blocked-at-handoff" | "budget-exceeded" | "ready" | "dirty-worktree" | "approval-blocked";
  passed: boolean;
  branch: string;
  reason?: string;
  checksReused: boolean;
  checksFailed: Array<{ component: string; checkType: string; success: boolean }>;
  evalsFailed: Array<{ id: string; passed: boolean; error?: string }>;
  budgetRemaining: { cost?: number; turns?: number; wallClock?: number };
}

export interface BlockEvent {
  source: "protected-paths" | "allowed-paths" | "secret-scan" | "ref-guard" | "budget-gate" | "handoff-gate";
  /** The tool call that was blocked. */
  toolCallId: string;
  tool: string;
  /** File path for write/edit, command for bash. */
  target: string;
  reason: string;
}

/** Minimal shape of pi.events used here (keeps tests simple). */
export interface HarnessEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}
