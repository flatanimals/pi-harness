/**
 * Events the harness extensions emit on `pi.events` so run-log (or any other
 * extension) can record what happened without sharing module state.
 */

export const HARNESS_EVENTS = {
  approval: "pi-harness:approval",
  check: "pi-harness:check",
  block: "pi-harness:block",
  budget: "pi-harness:budget-exceeded",
} as const;

export interface ApprovalEvent {
  /** The tool call the decision applies to. */
  toolCallId: string;
  tool: string;
  /** File path for write/edit, command for bash. */
  target: string;
  decision: "approved" | "rejected" | "aborted" | "blocked-headless";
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

export interface BlockEvent {
  source: "protected-paths" | "secret-scan" | "ref-guard" | "budget-gate";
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
