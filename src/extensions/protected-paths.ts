/**
 * protected-paths.ts: blocks writes/edits to files agents must never touch.
 *
 * Config-driven version that reads from harness.json:
 * - protectedPaths: array of path patterns to protect
 *
 * Default protected paths (always included):
 * - .env, .git/, node_modules/
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getConfig } from "../config/loader.js";
import { isPathProtected } from "../utils/path-matcher.js";

export default function protectedPaths(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") {
      return undefined;
    }

    const config = getConfig(process.cwd());
    const path = String((event.input as { path?: unknown }).path ?? "");
    const matchedPattern = isPathProtected(path, config.protectedPaths);

    if (!matchedPattern) {
      return undefined;
    }

    if (ctx.hasUI) {
      ctx.ui.notify(`Blocked write to protected path: ${path}`, "warning");
    }

    return {
      block: true,
      reason: `"${path}" is protected (matches "${matchedPattern}"). Use migrations, generators, or manual commands instead, or ask the user.`,
    };
  });
}
