/**
 * protected-paths.ts: blocks writes/edits to files agents must never touch.
 *
 * Config-driven version that reads from harness.json:
 * - protectedPaths: array of path patterns to protect
 *
 * Default protected paths (always included):
 * - .env, .git/, node_modules/, .pi/harness.json, harness.json, .pi/runs/
 *
 * Also intercepts bash commands that reference protected paths with
 * mutating operations (best-effort detection).
 *
 * LIMITATIONS:
 * - Cannot detect all mutations in bash: aliases, functions, scripts
 * - Cannot expand variables, globs, or command substitution
 * - Complex pipelines may bypass detection
 * - This is a conservative best-effort defense, not a security boundary
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import { isPathProtected } from "../utils/path-matcher.js";
import { analyzeBashCommand, patchApplyBlocked, pathReferencedInCommand } from "../utils/bash-analyzer.js";
import { HARNESS_EVENTS, type BlockEvent } from "./events.js";

export default function protectedPaths(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    const config = getEffectiveConfig(ctx);

    if (event.toolName === "bash") {
      const command = String((event.input as { command?: unknown }).command ?? "");
      const analysis = analyzeBashCommand(command);

      if (!analysis.isMutating) {
        return undefined;
      }

      if (patchApplyBlocked(command, config.protectedPaths, ctx.cwd)) {
        if (ctx.hasUI) {
          ctx.ui.notify("Blocked patch-apply command that could write a protected path", "warning");
        }
        const reason =
          "Patch-apply commands (git apply, git am, patch) are blocked unless every target can be proven not to match a protected path.";
        reportBlock(pi, event.toolCallId, "bash", command, reason);
        return { block: true, reason };
      }

      for (const protectedPattern of config.protectedPaths) {
        if (pathReferencedInCommand(command, protectedPattern, ctx.cwd)) {
          if (ctx.hasUI) {
            ctx.ui.notify(`Blocked bash command touching protected path: ${protectedPattern}`, "warning");
          }

          const reason = `Bash command references protected path "${protectedPattern}". Use migrations, generators, or manual commands instead.`;
          reportBlock(pi, event.toolCallId, "bash", command, reason);
          return { block: true, reason };
        }
      }

      return undefined;
    }

    if (event.toolName !== "write" && event.toolName !== "edit") {
      return undefined;
    }

    const path = String((event.input as { path?: unknown }).path ?? "");
    const matchedPattern = isPathProtected(path, config.protectedPaths, ctx.cwd);

    if (!matchedPattern) {
      return undefined;
    }

    if (ctx.hasUI) {
      ctx.ui.notify(`Blocked write to protected path: ${path}`, "warning");
    }

    const reason = `"${path}" is protected (matches "${matchedPattern}"). Use migrations, generators, or manual commands instead, or ask the user.`;
    reportBlock(pi, event.toolCallId, event.toolName, path, reason);
    return { block: true, reason };
  });
}

function reportBlock(pi: ExtensionAPI, toolCallId: string, tool: string, target: string, reason: string): void {
  const payload: BlockEvent = { source: "protected-paths", toolCallId, tool, target, reason };
  pi.events.emit(HARNESS_EVENTS.block, payload);
}
