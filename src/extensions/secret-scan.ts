/**
 * secret-scan.ts: hard gate against committing/pushing/writing secrets.
 *
 * On bash tool_call for git commit/push: scan staged (or unpushed) diff and block.
 * On every bash tool_call when blockOn includes write: also scan the command string
 * itself (heredocs, echo redirects, curl -H tokens) before anything lands.
 * On write/edit: scan new content and block before it lands.
 * Also blocks hook-bypass attempts and PI_HARNESS_SKIP_SCAN from agents.
 *
 * Findings report file, line, rule id only — never secret values.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { HARNESS_EVENTS, type BlockEvent } from "./events.js";
import { getEffectiveConfig } from "./effective-config.js";
import type { HarnessConfigWithDefaults } from "../config/types.js";
import {
  analyzeGitOps,
  collectGitInvocations,
  resolveGitInvocationRepo,
  scanContent,
  scanDiff,
  getStagedDiff,
  getUnpushedDiff,
  formatFindingsBlock,
  redactSecrets,
  type SecretFinding,
} from "../secret-scan/index.js";

function allowlistOptions(config: HarnessConfigWithDefaults) {
  return { allowlist: config.secretScan.allowlist };
}

export default function secretScan(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    const result = await evaluate(event, ctx);
    if (result?.block) {
      const input = event.input as { path?: unknown; command?: unknown };
      const target = event.toolName === "bash" ? redactSecrets(String(input.command ?? "")) : String(input.path ?? "");
      const payload: BlockEvent = {
        source: "secret-scan",
        toolCallId: event.toolCallId,
        tool: event.toolName,
        target,
        reason: result.reason ?? "",
      };
      pi.events.emit(HARNESS_EVENTS.block, payload);
    }
    return result;
  });
}

async function evaluate(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
  const config = getEffectiveConfig(ctx);
  if (!config.secretScan.enabled) {
    return undefined;
  }

  const blockOn = new Set(config.secretScan.blockOn);
  const mode = config.secretScan.scanner;
  const opts = allowlistOptions(config);

  if (event.toolName === "bash") {
    const command = String((event.input as { command?: unknown }).command ?? "");
    const gitOps = analyzeGitOps(command);

    // Agents must never set the human-only escape hatch on any git command
    if (gitOps.setsSkipScan && gitOps.isGit) {
      const reason = redactSecrets(
        "secret-scan blocked PI_HARNESS_SKIP_SCAN on a git command. " +
          "That env var is a human-only escape hatch; agents must not use it."
      );
      if (ctx.hasUI) {
        ctx.ui.notify(reason, "warning");
      }
      return { block: true, reason };
    }

    if (gitOps.hasHookBypass && (gitOps.isCommit || gitOps.isPush)) {
      const reason = redactSecrets(
        `secret-scan blocked hook bypass: ${gitOps.bypassReasons.join(", ")}. ` +
          `Do not use --no-verify, core.hooksPath overrides, or env tricks to skip hooks.`
      );
      if (ctx.hasUI) {
        ctx.ui.notify(reason, "warning");
      }
      return { block: true, reason };
    }

    // Scan the bash command string itself (heredocs, echo >, curl -H, …)
    if (blockOn.has("write") && command.trim()) {
      try {
        const { findings } = await scanContent("<bash-command>", command, mode, opts);
        if (findings.length > 0) {
          const reason = formatFindingsBlock(findings, "bash command");
          if (ctx.hasUI) {
            ctx.ui.notify(
              redactSecrets(`Blocked bash: ${findings.length} secret finding(s)`),
              "warning"
            );
          }
          return { block: true, reason: redactSecrets(reason) };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          block: true,
          reason: redactSecrets(`secret-scan failed to scan bash command (${msg}). Refusing to proceed.`),
        };
      }
    }

    const shouldScanCommit = gitOps.isCommit && blockOn.has("commit");
    const shouldScanPush = gitOps.isPush && blockOn.has("push");

    if (!shouldScanCommit && !shouldScanPush) {
      return undefined;
    }

    let findings: SecretFinding[] = [];
    let context = "commit";

    try {
      const invocations = collectGitInvocations(command).filter(
        (inv) => (inv.sub === "commit" && shouldScanCommit) || (inv.sub === "push" && shouldScanPush)
      );
      if (invocations.length === 0) {
        return {
          block: true,
          reason: redactSecrets(
            "secret-scan could not identify the git commit/push invocation to scan. Refusing to proceed."
          ),
        };
      }

      for (const inv of invocations) {
        const resolved = resolveGitInvocationRepo(ctx.cwd, inv.targeting);
        if (!resolved) {
          return {
            block: true,
            reason: redactSecrets(
              `secret-scan could not resolve the repository targeted by git ${inv.sub}. Refusing to proceed.`
            ),
          };
        }
        const target = {
          cwd: resolved.workTree,
          gitDir: resolved.gitDir,
          workTree: resolved.workTree,
        };
        if (inv.sub === "commit") {
          const diff = getStagedDiff(target);
          if (diff.trim()) {
            const result = await scanDiff(diff, mode, opts);
            if (result.findings.length > 0) {
              findings = result.findings;
              context = "commit (staged diff)";
              break;
            }
          }
        } else {
          const diff = getUnpushedDiff(target);
          if (diff.trim()) {
            const result = await scanDiff(diff, mode, opts);
            if (result.findings.length > 0) {
              findings = result.findings;
              context = "push (unpushed commits)";
              break;
            }
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        block: true,
        reason: redactSecrets(`secret-scan failed to scan (${msg}). Refusing to proceed.`),
      };
    }

    if (findings.length > 0) {
      const reason = formatFindingsBlock(findings, context);
      if (ctx.hasUI) {
        ctx.ui.notify(redactSecrets(`Blocked: ${findings.length} secret finding(s)`), "warning");
      }
      return { block: true, reason: redactSecrets(reason) };
    }

    return undefined;
  }

  if ((event.toolName === "write" || event.toolName === "edit") && blockOn.has("write")) {
    const path = String((event.input as { path?: unknown }).path ?? "");
    let content = "";

    if (event.toolName === "write") {
      content = String((event.input as { content?: unknown }).content ?? "");
    } else {
      const input = event.input as {
        newText?: string;
        edits?: Array<{ newText?: string }>;
      };
      if (input.edits && Array.isArray(input.edits)) {
        content = input.edits.map((e) => e.newText ?? "").join("\n");
      } else {
        content = String(input.newText ?? "");
      }
    }

    if (!content) {
      return undefined;
    }

    try {
      const { findings } = await scanContent(path, content, mode, opts);
      if (findings.length > 0) {
        const reason = formatFindingsBlock(findings, `write to ${path}`);
        if (ctx.hasUI) {
          ctx.ui.notify(redactSecrets(`Blocked write: ${findings.length} secret finding(s)`), "warning");
        }
        return { block: true, reason: redactSecrets(reason) };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        block: true,
        reason: redactSecrets(`secret-scan failed to scan write (${msg}). Refusing to proceed.`),
      };
    }
  }

  return undefined;
}
