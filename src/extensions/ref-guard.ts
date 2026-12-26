/**
 * ref-guard.ts: headless fence against protected-ref updates, merge, and publish.
 *
 * Active whenever `ctx.hasUI === false`, unless `refGuard.enabled` is false in a
 * trusted non-eval project. Interactive TUI/RPC sessions are unaffected.
 * `PI_HARNESS_CONTAINED=1` is metadata, not a requirement for this fence.
 *
 * Best-effort bash parsing is not a security boundary. The worktree, budgets,
 * secret-scan, and this no-merge/no-publish fence together contain a run.
 */

import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getEffectiveConfig } from "./effective-config.js";
import { HARNESS_EVENTS, type BlockEvent } from "./events.js";
import {
  analyzeCheckoutOrSwitch,
  analyzePush,
  analyzeRefUpdates,
  collectGitInvocations,
  gitInvocationHasTargetOverride,
  isOpaqueBranchSwitchTarget,
  refMatchesProtected,
  resolveGitInvocationRepo,
} from "../secret-scan/git-ops.js";
import {
  commandName,
  extractSubstitutions,
  parseRedirects,
  splitCommands,
  stripEnvAssignments,
  stripHeredocBodies,
  stripShellKeywords,
  tokenize,
  unwrapCommand,
} from "../utils/shell.js";

export interface RefGuardDecision {
  block: boolean;
  reason?: string;
}

function currentBranch(cwd: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf-8",
  });
  if (r.status !== 0) return null;
  const name = (r.stdout ?? "").trim();
  return name && name !== "HEAD" ? name : null;
}

function pushEnabled(configPush: boolean): boolean {
  const env = process.env.PI_HARNESS_PUSH_BRANCH;
  if (env === "1" || env === "true") return true;
  if (env === "0" || env === "false") return false;
  return configPush;
}

function isGhApiMerge(args: string[]): boolean {
  if (args[0] !== "api") return false;
  const joined = args.join(" ");
  if (/\bmergePullRequest\b/.test(joined)) return true;
  return args.some((arg) => /(?:^|\/)pulls\/[^/\s]+\/merge(?:\/|$|\?)/.test(arg));
}

function isMergeCommand(name: string, args: string[]): boolean {
  if (name === "gh") {
    if (args[0] === "pr" && args[1] === "merge") return true;
    if (args[0] === "merge") return true;
    if (isGhApiMerge(args)) return true;
  }
  if (name === "glab" && args[0] === "mr" && args[1] === "merge") return true;
  return false;
}

function isPublishCommand(name: string, args: string[]): boolean {
  if ((name === "npm" || name === "pnpm" || name === "yarn") && args.includes("publish")) return true;
  if (name === "docker" && args[0] === "push") return true;
  if (name === "cargo" && args[0] === "publish") return true;
  if (name === "gem" && args[0] === "push") return true;
  return false;
}

interface SimpleCommand {
  name: string;
  args: string[];
}

function collectCommands(command: string): SimpleCommand[] {
  const found: SimpleCommand[] = [];

  const visitScript = (script: string): void => {
    const { outer, inner } = extractSubstitutions(stripHeredocBodies(script));
    for (const segment of splitCommands(outer)) visitSegment(segment);
    for (const sub of inner) visitScript(sub);
  };

  const visitSegment = (segment: string): void => {
    const tokens = stripShellKeywords(tokenize(parseRedirects(segment).command));
    visitCommand(stripEnvAssignments(tokens));
  };

  const visitCommand = (tokens: string[]): void => {
    if (tokens.length === 0) return;
    const name = commandName(tokens[0]!);
    const args = tokens.slice(1);
    const wrapped = unwrapCommand(name, args);
    if (wrapped?.kind === "tokens") return visitCommand(stripEnvAssignments(wrapped.tokens));
    if (wrapped?.kind === "script") return visitScript(wrapped.script);
    found.push({ name, args });
  };

  visitScript(command);
  return found;
}

export function evaluateRefGuardCommand(
  command: string,
  options: {
    cwd: string;
    protectedRefs: string[];
    blockMerge: boolean;
    blockPublish: boolean;
    allowBranchPush: boolean;
    branch?: string | null;
  }
): RefGuardDecision {
  const branch = options.branch === undefined ? currentBranch(options.cwd) : options.branch;

  if (options.blockMerge || options.blockPublish) {
    for (const cmd of collectCommands(command)) {
      if (options.blockMerge && isMergeCommand(cmd.name, cmd.args)) {
        return { block: true, reason: `ref-guard blocked merge command: ${command}` };
      }
      if (options.blockPublish && isPublishCommand(cmd.name, cmd.args)) {
        return { block: true, reason: `ref-guard blocked publish command: ${command}` };
      }
    }
  }

  for (const inv of collectGitInvocations(command)) {
    if (options.blockMerge && inv.sub === "merge") {
      return { block: true, reason: `ref-guard blocked merge command: ${command}` };
    }

    if (options.blockMerge && inv.sub === "pull") {
      return { block: true, reason: `ref-guard blocked git pull: ${command}` };
    }

    if (inv.sub === "checkout" || inv.sub === "switch") {
      const parsed = analyzeCheckoutOrSwitch(inv.sub, inv.rest);
      if (parsed.kind === "file-restore") continue;
      if (parsed.kind === "create-branch" && parsed.newBranch) {
        if (refMatchesProtected(parsed.newBranch, options.protectedRefs)) {
          return {
            block: true,
            reason: `ref-guard blocked creating protected branch "${parsed.newBranch}"`,
          };
        }
        continue;
      }
      if (parsed.kind === "switch" && parsed.target) {
        if (isOpaqueBranchSwitchTarget(parsed.target) && options.protectedRefs.length > 0) {
          return {
            block: true,
            reason: `ref-guard blocked switching to unresolvable ref "${parsed.target}"`,
          };
        }
        if (refMatchesProtected(parsed.target, options.protectedRefs)) {
          return {
            block: true,
            reason: `ref-guard blocked switching to protected ref "${parsed.target}"`,
          };
        }
      }
      continue;
    }

    if (inv.sub === "push") {
      const parsed = analyzePush(inv.rest);
      if (parsed.pushesAllBranches) {
        return { block: true, reason: "ref-guard blocked git push --all/--mirror (includes protected refs)" };
      }

      let pushBranch = branch;
      if (parsed.usesCurrentBranch || parsed.targets.includes("HEAD") || gitInvocationHasTargetOverride(inv.targeting)) {
        const resolved = resolveGitInvocationRepo(options.cwd, inv.targeting);
        if (!resolved) {
          if (gitInvocationHasTargetOverride(inv.targeting) || options.branch === undefined) {
            return {
              block: true,
              reason: "ref-guard blocked git push (could not verify target repository HEAD)",
            };
          }
        } else if (gitInvocationHasTargetOverride(inv.targeting) || options.branch === undefined) {
          pushBranch = resolved.branch;
          if (parsed.usesCurrentBranch && !pushBranch) {
            return {
              block: true,
              reason: "ref-guard blocked git push (could not verify target repository HEAD)",
            };
          }
        }
      }

      const targets = parsed.usesCurrentBranch
        ? pushBranch
          ? [pushBranch]
          : []
        : parsed.targets.map((t) => (t === "HEAD" && pushBranch ? pushBranch : t));

      for (const target of targets) {
        if (refMatchesProtected(target, options.protectedRefs)) {
          return {
            block: true,
            reason: `ref-guard blocked push of protected ref "${target}"`,
          };
        }
      }

      if (!options.allowBranchPush) {
        return {
          block: true,
          reason:
            "ref-guard blocked in-session git push. Pass --push-branch or set handoff.pushBranch to allow the launcher to push agent/<runId>.",
        };
      }
      continue;
    }

    if (inv.sub === "commit") {
      const resolved = resolveGitInvocationRepo(options.cwd, inv.targeting);
      if (!resolved) {
        return {
          block: true,
          reason: "ref-guard blocked git commit (could not verify target repository HEAD)",
        };
      }
      // Redirected commits must resolve to a non-protected HEAD; fail closed.
      if (gitInvocationHasTargetOverride(inv.targeting)) {
        const targetBranch = resolved.branch;
        if (!targetBranch || refMatchesProtected(targetBranch, options.protectedRefs)) {
          return {
            block: true,
            reason: targetBranch
              ? `ref-guard blocked commit targeting protected ref "${targetBranch}"`
              : "ref-guard blocked git commit (could not verify target repository HEAD)",
          };
        }
      }
      continue;
    }

    const updated = analyzeRefUpdates(inv.sub, inv.rest);
    for (const target of updated) {
      if (refMatchesProtected(target, options.protectedRefs)) {
        return {
          block: true,
          reason: `ref-guard blocked ref update targeting protected ref "${target}"`,
        };
      }
    }
  }

  return { block: false };
}

export default function refGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    if (ctx.hasUI) return undefined;
    if (event.toolName !== "bash") return undefined;

    const config = getEffectiveConfig(ctx);
    if (!config.refGuard.enabled) return undefined;

    const command = String((event.input as { command?: unknown }).command ?? "");
    if (!command.trim()) return undefined;

    const decision = evaluateRefGuardCommand(command, {
      cwd: ctx.cwd,
      protectedRefs: config.containment.protectedRefs,
      blockMerge: config.containment.blockMerge,
      blockPublish: config.containment.blockPublish,
      allowBranchPush: pushEnabled(config.handoff.pushBranch),
    });

    if (!decision.block) return undefined;

    const reason = decision.reason ?? "ref-guard blocked command";
    if (ctx.hasUI) {
      ctx.ui.notify(reason, "warning");
    }
    const payload: BlockEvent = {
      source: "ref-guard",
      toolCallId: event.toolCallId,
      tool: "bash",
      target: command,
      reason,
    };
    pi.events.emit(HARNESS_EVENTS.block, payload);
    return { block: true, reason };
  });
}
