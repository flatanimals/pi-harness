/**
 * Task-level lifecycle helper.
 *
 * Pi fires `agent_start` for every low-level agent run. A single user prompt
 * can span several of them: auto-retries, compaction retries, queued
 * follow-ups and `agent_before_settle` continuations (e.g. checks-gate asking
 * the agent to fix failing tests) all start a new run without settling.
 * Only `agent_settled` marks the end of the task.
 *
 * Per-task state (approval, retry budgets, run logs, usage totals) must
 * therefore reset on the first `agent_start` after a settle, not on every one.
 *
 * run-log and usage-meter also share a task identity (`runId` / `sessionId`)
 * so their JSONL files can be joined without inventing a second correlation key.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { AgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type AgentStartHandler = (event: AgentStartEvent, ctx: ExtensionContext) => void | Promise<void>;

/** Join key shared by run-log and usage-meter for one task. */
export interface TaskIdentity {
  runId: string;
  sessionId: string;
}

interface IdentityStore {
  current: TaskIdentity | null;
  open: boolean;
}

/**
 * Per-async-context identity so concurrent eval worktrees in one process do
 * not share or clear each other's runId. Sequential Pi sessions use the
 * process-global fallback store.
 */
const identityAls = new AsyncLocalStorage<IdentityStore>();
const globalIdentity: IdentityStore = { current: null, open: false };

function identityStore(): IdentityStore {
  return identityAls.getStore() ?? globalIdentity;
}

/**
 * Run `fn` with an isolated task-identity store (used by parallel eval runs).
 */
export function runWithIsolatedTaskIdentity<T>(fn: () => T): T {
  return identityAls.run({ current: null, open: false }, fn);
}

/** Stable-enough id: `YYYYMMDD-HHMMSS-xxxx` (date prefix is the JSONL filename). */
export function generateRunId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const time = now.toISOString().slice(11, 19).replace(/:/g, "");
  // Extra entropy so concurrent isolations in the same second never collide.
  const random = randomBytes(3).toString("hex").slice(0, 4);
  return `${date}-${time}-${random}`;
}

/**
 * First caller in a task creates the identity; later callers reuse it so
 * run-log and usage-meter write the same `runId` / `sessionId`.
 */
export function beginTaskIdentity(sessionId?: string): TaskIdentity {
  const store = identityStore();
  if (!store.open || !store.current) {
    const envRunId = process.env.PI_HARNESS_RUN_ID;
    const runId =
      typeof envRunId === "string" && envRunId.length > 0 ? envRunId : generateRunId();
    store.current = {
      runId,
      sessionId: sessionId && sessionId.length > 0 ? sessionId : runId,
    };
    store.open = true;
  }
  return store.current;
}

export function getTaskIdentity(): TaskIdentity | null {
  const store = identityStore();
  return store.open ? store.current : null;
}

/** Clear after the task settles so the next prompt gets a fresh id. */
export function endTaskIdentity(): void {
  const store = identityStore();
  store.open = false;
  store.current = null;
}

/** Pi session id when the session manager is present (tests often omit it). */
export function resolveSessionId(ctx: ExtensionContext): string | undefined {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort model/provider from the extension context. */
export function resolveModelProvider(ctx: ExtensionContext): { model?: string; provider?: string } {
  const m = ctx.model as { id?: unknown; provider?: unknown } | undefined;
  const out: { model?: string; provider?: string } = {};
  if (typeof m?.id === "string" && m.id.length > 0) out.model = m.id;
  if (typeof m?.provider === "string" && m.provider.length > 0) out.provider = m.provider;
  return out;
}

/**
 * Call `handler` on the first `agent_start` of each task (the first one ever,
 * or the first after `agent_settled`). Register this where the per-task state
 * lives so each extension tracks the boundary independently.
 */
export function onTaskStart(pi: ExtensionAPI, handler: AgentStartHandler): void {
  let settled = true;

  pi.on("agent_start", async (event, ctx) => {
    if (!settled) return;
    settled = false;
    await handler(event, ctx);
  });

  pi.on("agent_settled", async () => {
    settled = true;
    // Identity is cleared here so a late settle handler in another extension
    // that already captured runId locally still works, while the next task
    // always allocates a new id on its first agent_start.
    endTaskIdentity();
  });
}
