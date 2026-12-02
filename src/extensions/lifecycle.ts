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
 */

import type { AgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type AgentStartHandler = (event: AgentStartEvent, ctx: ExtensionContext) => void | Promise<void>;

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
  });
}
