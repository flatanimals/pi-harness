/**
 * allowed-paths.ts: in-session defense-in-depth for `--allow-path`.
 *
 * Blocks `write` / `edit` tool calls whose target is outside the frozen
 * launcher scope. The launcher git-diff check remains the authoritative
 * fail-closed boundary, so `bash` writes cannot bypass handoff.
 */

import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pathIsAllowed, readSessionAllowedPathState } from "../run/allowed-paths.js";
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

function repoRelativeToolPath(raw: string, cwd: string): string | null {
  const path = raw.startsWith("@") ? raw.slice(1) : raw;
  if (!path) return null;
  const root = resolve(cwd);
  const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const rel = relative(root, absolute);
  if (!rel || rel === "") return null;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function isWriteAllowed(path: string, allowedPaths: string[], cwd: string): boolean {
  const rel = repoRelativeToolPath(path, cwd);
  if (!rel) return false;
  if (!pathIsAllowed(rel, allowedPaths)) return false;

  const root = resolve(cwd);
  let current = root;
  for (const part of rel.split("/")) {
    current = join(current, part);
    try {
      const st = lstatSync(current);
      if (!st.isSymbolicLink()) continue;
      const target = readlinkSync(current);
      if (!target || target.startsWith("/") || /^[A-Za-z]:/.test(target)) return false;
      const resolved = resolve(dirname(current), target);
      const targetRel = relative(root, resolved);
      if (!targetRel || targetRel === ".." || targetRel.startsWith(`..${sep}`) || isAbsolute(targetRel)) {
        return false;
      }
      if (!pathIsAllowed(targetRel.split(sep).join("/"), allowedPaths)) return false;
    } catch {
      // Path does not exist yet; the repo-relative name is enough.
    }
  }
  return true;
}
