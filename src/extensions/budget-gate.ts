/**
 * budget-gate.ts: in-session hard limits for cost, turns, wall-clock, and tool retries.
 *
 * Observation hooks only record. Enforcement happens on the next `tool_call`
 * (`{ block, terminate }`) or via `ctx.abort()` when no further tool call arrives.
 * After a trip, `agent_before_settle` refuses continuation so checks-gate cannot
 * start another retry loop.
 *
 * Interactive sessions with omitted budgets stay unlimited. `pi-harness run`
 * stamps resolved caps in the environment; those values win over harness.json.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import { onTaskStart } from "./lifecycle.js";
import { usageFromMessage } from "../usage/attribution.js";
import { resolveSessionBudget, type SessionBudget } from "../run/budget.js";
import {
  HARNESS_EVENTS,
  type BlockEvent,
  type BudgetExceededEvent,
} from "./events.js";

export type BudgetKind = BudgetExceededEvent["budget"];

export interface BudgetTotals {
  costUsd: number;
  turns: number;
  wallClockMs: number;
  toolRetries: Record<string, number>;
}

export interface BudgetRemaining {
  costUsd?: number;
  turns?: number;
  wallClockMs?: number;
}

export interface BudgetSnapshot {
  resolved: SessionBudget;
  used: BudgetTotals;
  remaining: BudgetRemaining;
  exceeded: boolean;
  exceededBudget?: BudgetKind;
  reason?: string;
}

interface BudgetState {
  resolved: SessionBudget;
  startedAt: number;
  costUsd: number;
  turns: number;
  attempts: Map<string, number>;
  failures: Map<string, number>;
  retries: Map<string, number>;
  exceeded: boolean;
  exceededBudget?: BudgetKind;
  reason?: string;
}

function emptyState(): BudgetState {
  return {
    resolved: {},
    startedAt: 0,
    costUsd: 0,
    turns: 0,
    attempts: new Map(),
    failures: new Map(),
    retries: new Map(),
    exceeded: false,
  };
}

let state: BudgetState = emptyState();

function retriesRecord(): Record<string, number> {
  return Object.fromEntries(state.retries);
}

function elapsedMs(): number {
  if (state.startedAt === 0) return 0;
  return Math.max(0, Date.now() - state.startedAt);
}

function remainingOf(resolved: SessionBudget, used: BudgetTotals): BudgetRemaining {
  const remaining: BudgetRemaining = {};
  if (resolved.maxCostUsd !== undefined) {
    remaining.costUsd = Math.max(0, resolved.maxCostUsd - used.costUsd);
  }
  if (resolved.maxTurns !== undefined) {
    remaining.turns = Math.max(0, resolved.maxTurns - used.turns);
  }
  if (resolved.maxWallClockMs !== undefined) {
    remaining.wallClockMs = Math.max(0, resolved.maxWallClockMs - used.wallClockMs);
  }
  return remaining;
}

/** Live resolved budget, usage, and remaining caps for later containment slices. */
export function getBudgetSnapshot(): BudgetSnapshot {
  const used: BudgetTotals = {
    costUsd: state.costUsd,
    turns: state.turns,
    wallClockMs: elapsedMs(),
    toolRetries: retriesRecord(),
  };
  const snapshot: BudgetSnapshot = {
    resolved: { ...state.resolved },
    used,
    remaining: remainingOf(state.resolved, used),
    exceeded: state.exceeded,
  };
  if (state.exceededBudget !== undefined) snapshot.exceededBudget = state.exceededBudget;
  if (state.reason !== undefined) snapshot.reason = state.reason;
  return snapshot;
}

export function isBudgetExceeded(): boolean {
  return state.exceeded;
}

/** Reset module state (tests). */
export function resetBudgetState(): void {
  state = emptyState();
}

function formatResolved(resolved: SessionBudget): string {
  const parts = [
    `maxCostUsd=${resolved.maxCostUsd ?? "unlimited"}`,
    `maxTurns=${resolved.maxTurns ?? "unlimited"}`,
    `maxWallClockMs=${resolved.maxWallClockMs ?? "unlimited"}`,
    `maxToolRetries=${resolved.maxToolRetries ?? "unlimited"}`,
  ];
  return parts.join(" ");
}

function trip(kind: BudgetKind, reason: string, pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (state.exceeded) return;
  state.exceeded = true;
  state.exceededBudget = kind;
  state.reason = reason;

  const payload: BudgetExceededEvent = {
    budget: kind,
    reason,
    totals: getBudgetSnapshot().used,
  };
  pi.events.emit(HARNESS_EVENTS.budget, payload);

  if (ctx.hasUI) ctx.ui.notify(`Budget exceeded: ${reason}`, "error");
  else console.error(`[pi-harness] budget exceeded: ${reason}`);
}

function evaluateLimits(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (state.exceeded) return;
  const { resolved } = state;

  if (resolved.maxCostUsd !== undefined && state.costUsd >= resolved.maxCostUsd) {
    trip(
      "maxCostUsd",
      `cost budget exceeded (maxCostUsd=${resolved.maxCostUsd}, used=${state.costUsd})`,
      pi,
      ctx
    );
    return;
  }

  if (resolved.maxTurns !== undefined && state.turns > resolved.maxTurns) {
    trip(
      "maxTurns",
      `turn budget exceeded (maxTurns=${resolved.maxTurns}, used=${state.turns})`,
      pi,
      ctx
    );
    return;
  }

  const wall = elapsedMs();
  if (resolved.maxWallClockMs !== undefined && wall >= resolved.maxWallClockMs) {
    trip(
      "maxWallClockMs",
      `wall-clock budget exceeded (maxWallClockMs=${resolved.maxWallClockMs}, elapsed=${wall})`,
      pi,
      ctx
    );
    return;
  }

  if (resolved.maxToolRetries !== undefined) {
    for (const [tool, retries] of state.retries) {
      if (retries > resolved.maxToolRetries) {
        trip(
          "maxToolRetries",
          `tool retry budget exceeded (maxToolRetries=${resolved.maxToolRetries}, tool=${tool}, retries=${retries})`,
          pi,
          ctx
        );
        return;
      }
    }
  }
}

function abortIfExceeded(ctx: ExtensionContext): void {
  if (state.exceeded) ctx.abort();
}

function wouldExceedToolRetries(toolName: string): boolean {
  const cap = state.resolved.maxToolRetries;
  if (cap === undefined) return false;
  const failed = (state.failures.get(toolName) ?? 0) > 0;
  const retries = state.retries.get(toolName) ?? 0;
  return failed && retries >= cap;
}

function recordCost(message: unknown): void {
  const usage = usageFromMessage(message);
  if (!usage) return;
  state.costUsd += usage.cost;
}

export default function budgetGate(pi: ExtensionAPI): void {
  onTaskStart(pi, async (_event, ctx) => {
    const config = getEffectiveConfig(ctx);
    state = emptyState();
    state.resolved = resolveSessionBudget(config.budget, process.env);
    state.startedAt = Date.now();

    const line = `budget ${formatResolved(state.resolved)}`;
    if (ctx.hasUI) ctx.ui.notify(line, "info");
    else console.log(`[pi-harness] ${line}`);
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (
      !state.exceeded &&
      state.resolved.maxTurns !== undefined &&
      state.turns >= state.resolved.maxTurns
    ) {
      trip(
        "maxTurns",
        `turn budget exceeded (maxTurns=${state.resolved.maxTurns}, used=${state.turns})`,
        pi,
        ctx
      );
      abortIfExceeded(ctx);
      return;
    }
    state.turns += 1;
    evaluateLimits(pi, ctx);
    abortIfExceeded(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    recordCost(event.message);
    evaluateLimits(pi, ctx);
    abortIfExceeded(ctx);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const tool = event.toolName;
    const prevAttempts = state.attempts.get(tool) ?? 0;
    state.attempts.set(tool, prevAttempts + 1);
    if (prevAttempts > 0 && (state.failures.get(tool) ?? 0) > 0) {
      state.retries.set(tool, (state.retries.get(tool) ?? 0) + 1);
    }
    if (event.isError) {
      state.failures.set(tool, (state.failures.get(tool) ?? 0) + 1);
    }
    evaluateLimits(pi, ctx);
    abortIfExceeded(ctx);
  });

  pi.on("tool_call", async (event, ctx) => {
    evaluateLimits(pi, ctx);

    if (!state.exceeded && wouldExceedToolRetries(event.toolName)) {
      const cap = state.resolved.maxToolRetries!;
      const retries = (state.retries.get(event.toolName) ?? 0) + 1;
      trip(
        "maxToolRetries",
        `tool retry budget exceeded (maxToolRetries=${cap}, tool=${event.toolName}, retries=${retries})`,
        pi,
        ctx
      );
    }

    if (!state.exceeded) return undefined;

    const reason = state.reason ?? "budget exceeded";
    const target =
      event.toolName === "bash"
        ? String((event.input as { command?: unknown }).command ?? "")
        : String((event.input as { path?: unknown }).path ?? event.toolName);
    const block: BlockEvent = {
      source: "budget-gate",
      toolCallId: event.toolCallId,
      tool: event.toolName,
      target,
      reason,
    };
    pi.events.emit(HARNESS_EVENTS.block, block);
    ctx.abort();
    return { block: true, terminate: true, reason: `Budget gate: ${reason}` };
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    evaluateLimits(pi, ctx);
    if (!state.exceeded) return undefined;
    ctx.abort();
    return { continue: false };
  });
}

/**
 * Registered after checks-gate so a later `continue: true` cannot restart the
 * retry loop once the budget is gone. Pi uses the last defined `continue`.
 */
export function registerBudgetSettleFence(pi: ExtensionAPI): void {
  pi.on("agent_before_settle", async (_event, ctx) => {
    evaluateLimits(pi, ctx);
    if (!state.exceeded) return undefined;
    ctx.abort();
    return { continue: false };
  });
}
