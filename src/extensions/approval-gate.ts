/**
 * approval-gate.ts: human-in-the-loop gate for Pi.
 *
 * Config-driven version that reads from harness.json:
 * - approval.mode: "required" | "off"
 * - approval.exemptPaths: glob patterns for paths that don't need approval
 * - planDir: automatically exempt (plan-first workflow)
 *
 * Behavior:
 * - Holds the FIRST write/edit of each agent run
 * - Shows the plan and proposed change, blocks until user approves
 * - After approval, the rest of that run goes through
 * - Headless mode (no UI) fails closed
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { getConfig, clearConfigCache } from "../config/loader.js";
import { isPathExempt } from "../utils/path-matcher.js";

export default function approvalGate(pi: ExtensionAPI): void {
  let approved = false;
  let lastPlan = "";

  pi.on("agent_start", async () => {
    approved = false;
    lastPlan = "";
    clearConfigCache();
  });

  pi.on("turn_end", async (event) => {
    const parts = (event.message as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
    const text = parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
    if (text) lastPlan = text;
  });

  pi.on("tool_call", async (event, ctx) => {
    const config = getConfig(process.cwd());

    if (config.approval.mode === "off") return undefined;
    if (approved) return undefined;
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;

    const path = String((event.input as { path?: unknown }).path ?? "");

    if (isPathExempt(path, config.approval.exemptPaths)) {
      return undefined;
    }

    if (!ctx.hasUI) {
      return {
        block: true,
        reason:
          "Approval gate: no UI to approve writes. Re-run interactively or with --mode rpc, or set approval.mode to 'off' in harness.json.",
      };
    }

    let change = "";
    if (isToolCallEventType("write", event)) {
      const content = String(event.input.content ?? "");
      change = `WRITE ${path} (${content.length} chars)\n${content.slice(0, 1500)}`;
    } else if (isToolCallEventType("edit", event)) {
      const input = event.input as { path?: string; edits?: Array<{ oldText?: string; newText?: string }>; oldText?: string; newText?: string };
      const edits = input.edits ?? [{ oldText: input.oldText, newText: input.newText }];
      change = `EDIT ${path}\n${edits
        .map(
          (e) =>
            `- ${String(e.oldText ?? "").slice(0, 300)}\n+ ${String(e.newText ?? "").slice(0, 300)}`
        )
        .join("\n---\n")}`;
    }

    const choice = await ctx.ui.select(
      `Agent wants to start changing files.\n\nPLAN:\n${lastPlan.slice(0, 2000) || "(no plan stated)"}\n\nFIRST CHANGE:\n${change}\n\nApprove?`,
      ["Approve this run", "Reject with feedback", "Abort"]
    );

    if (choice === "Approve this run") {
      approved = true;
      return undefined;
    }

    if (choice === "Reject with feedback") {
      const note = await ctx.ui.editor("Tell the agent what to change in its plan:", "");
      return {
        block: true,
        reason: `User rejected the change. Feedback: ${note ?? "(none)"}. Revise the plan and ask again.`,
      };
    }

    return { block: true, reason: "User aborted.", terminate: true };
  });

  pi.registerCommand("approve-off", {
    description: "Disable the approval gate for the rest of this run",
    handler: async (_args, ctx) => {
      approved = true;
      ctx.ui.notify("Approval gate off for this run", "warning");
    },
  });
}
