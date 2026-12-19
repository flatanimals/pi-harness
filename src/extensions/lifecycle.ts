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

import type { AgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type AgentStartHandler = (event: AgentStartEvent, ctx: ExtensionContext) => void | Promise<void>;

/** Join key shared by run-log and usage-meter for one task. */
export interface TaskIdentity {
  runId: string;
  sessionId: string;
}

let currentIdentity: TaskIdentity | null = null;
/** True from the first `beginTaskIdentity` of a task until settle. */
let identityOpen = false;

/** Stable-enough id: `YYYYMMDD-HHMMSS-xxxx` (date prefix is the JSONL filename). */
export function generateRunId(): string {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replace(/-/g, "");
  const time = now.toISOString().slice(11, 19).replace(/:/g, "");
  const random = Math.random().toString(36).slice(2, 6);
  return `${date}-${time}-${random}`;
}

/**
 * First caller in a task creates the identity; later callers reuse it so
 * run-log and usage-meter write the same `runId` / `sessionId`.
 */
export function beginTaskIdentity(sessionId?: string): TaskIdentity {
  if (!identityOpen || !currentIdentity) {
    const runId = generateRunId();
    currentIdentity = {
      runId,
      sessionId: sessionId && sessionId.length > 0 ? sessionId : runId,
    };
    identityOpen = true;
  }
  return currentIdentity;
}

export function getTaskIdentity(): TaskIdentity | null {
  return identityOpen ? currentIdentity : null;
}

/** Clear after the task settles so the next prompt gets a fresh id. */
export function endTaskIdentity(): void {
  identityOpen = false;
  currentIdentity = null;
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
