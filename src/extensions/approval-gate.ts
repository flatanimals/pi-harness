/**
 * approval-gate.ts: human-in-the-loop gate for Pi.
 *
 * Config-driven version that reads from harness.json:
 * - approval.mode: "required" | "contained" | "off"
 * - approval.exemptPaths: glob patterns for paths that don't need approval
 * - planDir: automatically exempt (plan-first workflow)
 *
 * Behavior:
 * - Holds the FIRST write/edit/mutating-bash of each task (a user prompt,
 *   including any retries and continuations until the agent settles)
 * - Shows the plan and proposed change, blocks until user approves
 * - After approval, the rest of that run goes through
 * - Headless mode (no UI) fails closed when approval is required
 * - "contained" allows autonomous writes only in a verified linked worktree
 *   on agent/<runId> with resolved budgets and no UI; otherwise fails closed
 * - Read-only bash commands (ls, cat, grep, git status/diff/log, etc.) pass
 * - Unrecognized commands are treated as mutating and need approval
 * - Commands exactly matching a configured component check (test/lint/typecheck/eval) pass
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import { isPathExempt, isPathInsideRoot } from "../utils/path-matcher.js";
import { analyzeBashCommand } from "../utils/bash-analyzer.js";
import { commandName, extractSubstitutions, parseRedirects, splitCommands, tokenize } from "../utils/shell.js";
import type { HarnessConfigWithDefaults } from "../config/types.js";
import { HARNESS_EVENTS, type ApprovalEvent, type ContainmentBlockedEvent } from "./events.js";
import { onTaskStart } from "./lifecycle.js";
import {
  evaluateContainmentActivation,
  evaluateContainedBash,
  formatMissingRequirements,
  isPushEnabled,
} from "../run/containment.js";

const normalizeCommand = (c: string) => c.trim().replace(/\s+/g, " ");

/** Local stdout filters that may follow a configured check via `|`. */
const CHECK_STDOUT_FILTERS = new Set(["head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "cat"]);

function isCheckStdoutFilter(segment: string): boolean {
  const { command: bare, writes } = parseRedirects(segment);
  if (writes.length > 0) return false;
  const tokens = tokenize(bare);
  if (tokens.length === 0) return false;
  const name = commandName(tokens[0]!);
  if (!CHECK_STDOUT_FILTERS.has(name)) return false;
  if (name === "rg" && tokens.some((t) => t === "--pre" || t === "--pre-glob" || t.startsWith("--pre=") || t.startsWith("--pre-glob="))) {
    return false;
  }
  return true;
}

/** Split on `|` / `|&` only, leaving `&&`, `||`, and `;` intact. */
function splitPipes(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  const src = command.replace(/\\\r?\n/g, " ");

  const push = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const next = src[i + 1];
    const prev = src[i - 1];

    if (c === "\\" && !inSingle) {
      current += c + (next ?? "");
      i++;
      continue;
    }
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      current += c;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      current += c;
      continue;
    }
    if (inSingle || inDouble) {
      current += c;
      continue;
    }
    if (c === "|" && prev !== ">") {
      if (next === "&") i++;
      else if (c === "|" && next === "|") {
        current += "||";
        i += 1;
        continue;
      }
      push();
      continue;
    }
    current += c;
  }
  push();
  return segments;
}

/**
 * True when `command` runs one of the test/lint/typecheck/eval commands from
 * harness.json, optionally with harmless redirects (`2>&1`, `2>/dev/null`)
 * and a closed set of local stdout filters (`| tail -20`, `| grep FAIL`).
 * Network tools and other chained commands do not qualify.
 */
export function isConfiguredCheckCommand(command: string, config: HarnessConfigWithDefaults): boolean {
  const configured = new Set(
    config.components
      .flatMap((c) => [c.test, c.lint, c.typecheck, c.eval])
      .flatMap((check) => (check ? [normalizeCommand(check.command)] : []))
  );
  if (configured.size === 0 || !normalizeCommand(command)) return false;
  if (extractSubstitutions(command).inner.length > 0) return false;
  if (configured.has(normalizeCommand(command))) return true;

  const pipeSegments = splitPipes(command);
  if (pipeSegments.length !== splitCommands(command).length) return false;

  let sawCheck = false;
  for (const segment of pipeSegments) {
    const { command: bare, writes } = parseRedirects(segment);
    if (writes.length > 0) return false;
    if (configured.has(normalizeCommand(bare))) {
      sawCheck = true;
    } else if (!sawCheck || !isCheckStdoutFilter(segment)) {
      return false;
    }
  }
  return sawCheck;
}

export default function approvalGate(pi: ExtensionAPI): void {
  let approved = false;
  let lastPlan = "";

  const report = (toolCallId: string, tool: string, target: string, decision: ApprovalEvent["decision"]) => {
    const payload: ApprovalEvent = { toolCallId, tool, target, decision };
    pi.events.emit(HARNESS_EVENTS.approval, payload);
    if (decision === "contained") {
      pi.events.emit(HARNESS_EVENTS.approvalContained, payload);
    }
  };

  const failClosedContained = (
    toolCallId: string,
    tool: string,
    target: string,
    ctx: { cwd: string; hasUI: boolean },
    extraReason?: string
  ) => {
    const activation = evaluateContainmentActivation({ cwd: ctx.cwd, hasUI: ctx.hasUI });
    const missing = activation.missing;
    const missingText = missing.length > 0 ? formatMissingRequirements(missing) : "contained-policy";
    const reason =
      extraReason ??
      `Approval gate: contained mode is not active (missing: ${missingText}). Blocked ${tool} ${target}. Forged PI_HARNESS_CONTAINED or PI_HARNESS_BRANCH does not unlock writes.`;
    report(toolCallId, tool, target, "blocked-headless");
    const payload: ContainmentBlockedEvent = {
      missing,
      tool,
      target,
      reason,
      branch: activation.branch,
      linkedWorktree: activation.linkedWorktree,
      env: activation.env,
    };
    pi.events.emit(HARNESS_EVENTS.containment, payload);
    if (!ctx.hasUI) {
      console.error(`[pi-harness] containment blocked: missing ${missingText}; action ${tool} ${target}`);
    }
    return { block: true as const, reason };
  };

  // Approval lasts for the whole task, including continuations and retries
  onTaskStart(pi, () => {
    approved = false;
    lastPlan = "";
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
    const config = getEffectiveConfig(ctx);

    if (config.approval.mode === "off") return undefined;
    if (approved) return undefined;

    const containedMode = config.approval.mode === "contained";
    const activation = containedMode
      ? evaluateContainmentActivation({ cwd: ctx.cwd, hasUI: ctx.hasUI })
      : null;

    if (event.toolName === "bash") {
      const command = String((event.input as { command?: unknown }).command ?? "");

      // Check commands declared in harness.json are trusted by the user already
      if (isConfiguredCheckCommand(command, config)) {
        return undefined;
      }

      const analysis = analyzeBashCommand(command);

      if (analysis.isReadOnly) {
        return undefined;
      }

      if (!analysis.isMutating) {
        return undefined;
      }

      const allExempt = analysis.referencedPaths.length > 0 &&
        analysis.referencedPaths.every((p) => isPathExempt(p, config.approval.exemptPaths, ctx.cwd));
      if (allExempt) {
        return undefined;
      }

      if (containedMode) {
        if (!activation?.active) {
          return failClosedContained(event.toolCallId, "bash", command, ctx);
        }
        const decision = evaluateContainedBash(command, {
          allowedCommands: config.containment.allowedCommands,
          isCheckCommand: (candidate) => isConfiguredCheckCommand(candidate, config),
          allowBranchPush: isPushEnabled(config.handoff.pushBranch),
          cwd: ctx.cwd,
          worktreeRoot: ctx.cwd,
        });
        if (decision.allow) {
          report(event.toolCallId, "bash", command, "contained");
          return undefined;
        }
        return failClosedContained(
          event.toolCallId,
          "bash",
          command,
          ctx,
          `Approval gate: ${decision.reason ?? "contained mode blocked mutating bash"}.`
        );
      }

      if (!ctx.hasUI) {
        report(event.toolCallId, "bash", command, "blocked-headless");
        return {
          block: true,
          reason: `Approval gate: mutating bash command blocked in headless mode (${analysis.reason}). Re-run interactively or with --mode rpc, or use pi-harness run with approval.mode "contained" in a verified agent/<runId> worktree.`,
        };
      }

      const choice = await ctx.ui.select(
        `Agent wants to run a mutating command before approval.\n\nPLAN:\n${lastPlan.slice(0, 2000) || "(no plan stated)"}\n\nCOMMAND:\n${command.slice(0, 1500)}\n\nReason: ${analysis.reason}\n\nApprove?`,
        ["Approve this run", "Reject with feedback", "Abort"]
      );

      if (choice === "Approve this run") {
        approved = true;
        report(event.toolCallId, "bash", command, "approved");
        return undefined;
      }

      if (choice === "Reject with feedback") {
        const note = await ctx.ui.editor("Tell the agent what to change:", "");
        report(event.toolCallId, "bash", command, "rejected");
        return {
          block: true,
          reason: `User rejected the command. Feedback: ${note ?? "(none)"}. Revise and ask again.`,
        };
      }

      report(event.toolCallId, "bash", command, "aborted");
      return { block: true, reason: "User aborted.", terminate: true };
    }

    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;

    const path = String((event.input as { path?: unknown }).path ?? "");

    if (containedMode) {
      if (!activation?.active) {
        return failClosedContained(event.toolCallId, event.toolName, path, ctx);
      }
      if (!isPathInsideRoot(path, ctx.cwd, ctx.cwd)) {
        return failClosedContained(
          event.toolCallId,
          event.toolName,
          path,
          ctx,
          `Approval gate: contained mode blocked ${event.toolName} outside the worktree (${path}).`
        );
      }
      report(event.toolCallId, event.toolName, path, "contained");
      return undefined;
    }

    if (isPathExempt(path, config.approval.exemptPaths, ctx.cwd)) {
      return undefined;
    }

    if (!ctx.hasUI) {
      report(event.toolCallId, event.toolName, path, "blocked-headless");
      return {
        block: true,
        reason:
          "Approval gate: no UI to approve writes. Re-run interactively or with --mode rpc, or use pi-harness run with approval.mode \"contained\" in a verified agent/<runId> worktree.",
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
      report(event.toolCallId, event.toolName, path, "approved");
      return undefined;
    }

    if (choice === "Reject with feedback") {
      const note = await ctx.ui.editor("Tell the agent what to change in its plan:", "");
      report(event.toolCallId, event.toolName, path, "rejected");
      return {
        block: true,
        reason: `User rejected the change. Feedback: ${note ?? "(none)"}. Revise the plan and ask again.`,
      };
    }

    report(event.toolCallId, event.toolName, path, "aborted");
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
