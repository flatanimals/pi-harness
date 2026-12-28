/**
 * allowed-paths.ts: in-session defense-in-depth for `--allow-path`.
 *
 * Blocks `write` / `edit` tool calls whose target is outside the frozen
 * launcher scope. The launcher git-diff check remains the authoritative
 * fail-closed boundary, so `bash` writes cannot bypass handoff.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPathInsideRoot, pathMatchesPattern } from "../utils/path-matcher.js";
import { readSessionAllowedPathState } from "../run/allowed-paths.js";
import { HARNESS_EVENTS, type BlockEvent } from "./events.js";

export default function allowedPathsGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") {
      return undefined;
    }

    const state = readSessionAllowedPathState();
    if (!state.invalid && state.allowedPaths.length === 0) return undefined;

    const path = String((event.input as { path?: unknown }).path ?? "");
    if (!state.invalid && isWriteAllowed(path, state.allowedPaths, ctx.cwd)) {
      return undefined;
    }

    const scope = state.invalid ? "invalid launcher stamp" : state.allowedPaths.join(", ");
    const reason = `"${path}" is outside the allowed path scope (${scope}). This task may only change files matching --allow-path.`;
    if (ctx.hasUI) {
      ctx.ui.notify(`Blocked write outside --allow-path: ${path}`, "warning");
    }
    const payload: BlockEvent = {
      source: "allowed-paths",
      toolCallId: event.toolCallId,
      tool: event.toolName,
      target: path,
      reason,
    };
    pi.events.emit(HARNESS_EVENTS.block, payload);
    return { block: true, reason };
  });
}

function isWriteAllowed(path: string, allowedPaths: string[], cwd: string): boolean {
  if (!path) return false;
  if (!isPathInsideRoot(path, cwd, cwd)) return false;
  return allowedPaths.some((pattern) => pathMatchesPattern(path, pattern, cwd));
}
