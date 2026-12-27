/**
 * Offline mock Pi session: registers real harness extensions and feeds
 * scripted tool actions through them (no network / API keys).
 */

import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { spawnChildEnv } from "../run/child-env.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearConfigCache } from "../config/loader.js";
import { HARNESS_EVENTS, type BlockEvent, type CheckEvent } from "../extensions/events.js";
import protectedPaths from "../extensions/protected-paths.js";
import secretScan from "../extensions/secret-scan.js";
import approvalGate from "../extensions/approval-gate.js";
import runLog from "../extensions/run-log.js";
import usageMeter from "../extensions/usage-meter.js";
import { redactSecrets } from "../secret-scan/redact.js";
import type { CaseRunArtifacts, MockAction } from "./types.js";

type ToolHandler = (
  event: { toolName: string; toolCallId: string; input: Record<string, unknown> },
  ctx: ExtensionContext
) => Promise<{ block?: boolean; reason?: string } | undefined>;

type NamedHandler = (...args: unknown[]) => unknown | Promise<unknown>;

class MockEventBus {
  private readonly emitter = new EventEmitter();

  emit(channel: string, data: unknown): void {
    this.emitter.emit(channel, data);
  }

  on(channel: string, handler: (data: unknown) => void): () => void {
    this.emitter.on(channel, handler);
    return () => this.emitter.off(channel, handler);
  }
}

class MockPiAPI {
  readonly events = new MockEventBus();
  private readonly handlers = new Map<string, NamedHandler[]>();
  private toolCallId = 0;

  on(name: string, handler: NamedHandler): void {
    const list = this.handlers.get(name) ?? [];
    list.push(handler);
    this.handlers.set(name, list);
  }

  registerCommand(_name: string, _opts: unknown): void {
    // no-op for mock sessions
  }

  async exec(
    cmd: string,
    args: string[],
    opts?: { cwd?: string }
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const r = spawnSync(cmd, args, {
      cwd: opts?.cwd,
      encoding: "utf-8",
      env: spawnChildEnv(),
    });
    return {
      code: r.status ?? 1,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  }

  async fire(name: string, event: unknown, ctx: ExtensionContext): Promise<unknown> {
    for (const handler of this.handlers.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (
        result &&
        typeof result === "object" &&
        "block" in result &&
        (result as { block?: boolean }).block
      ) {
        return result;
      }
    }
    return undefined;
  }

  nextToolCallId(): string {
    this.toolCallId += 1;
    return `mock-tool-${this.toolCallId}`;
  }

  toolCallHandlers(): ToolHandler[] {
    return (this.handlers.get("tool_call") ?? []) as ToolHandler[];
  }
}

function makeCtx(cwd: string, modelId: string): ExtensionContext {
  // hasUI=true so usage-meter summary goes to notify (no-op) instead of console.log,
  // while still writing the totals JSONL line for harnessLog graders.
  return {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      notify: () => undefined,
      select: async () => undefined,
      editor: async () => undefined,
    },
    sessionManager: {
      getSessionId: () => `eval-session-${cwd.slice(-8)}`,
    },
    model: { id: modelId, provider: "mock" },
  } as unknown as ExtensionContext;
}

/**
 * Deterministic offline usage derived from the model id so multi-model
 * comparison tables show distinct token/cost totals without API keys.
 */
export function syntheticUsageForModel(model: string): {
  input: number;
  output: number;
  total: number;
  cost: number;
} {
  let hash = 2166136261;
  for (let i = 0; i < model.length; i++) {
    hash ^= model.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const u = hash >>> 0;
  const input = 100 + (u % 900);
  const output = 50 + ((u >>> 8) % 450);
  const cost = Number((((u % 10_000) + 1) / 1_000_000).toFixed(6));
  return { input, output, total: input + output, cost };
}

function readRunsDir(cwd: string): { runLogText: string; usageLogText: string } {
  const runsDir = resolve(cwd, ".pi", "runs");
  let runLogText = "";
  let usageLogText = "";
  if (!existsSync(runsDir)) return { runLogText, usageLogText };

  for (const name of readdirSync(runsDir)) {
    const content = readFileSync(join(runsDir, name), "utf-8");
    if (name.endsWith(".usage.jsonl")) usageLogText += content;
    else if (name.endsWith(".jsonl")) runLogText += content;
  }
  return { runLogText, usageLogText };
}

function parseArtifactsFromLogs(
  runLogText: string,
  usageLogText: string,
  durationMs: number,
  liveBlocks: BlockEvent[],
  liveChecks: CheckEvent[]
): CaseRunArtifacts {
  let runId: string | undefined;
  let sessionId: string | undefined;
  const blocks = [...liveBlocks];
  const checkResults = [...liveChecks];

  for (const line of runLogText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        runId?: string;
        sessionId?: string;
        event?: string;
        data?: {
          blocks?: BlockEvent[];
          checkResults?: CheckEvent[];
          duration?: number;
        };
      };
      if (entry.runId) runId = entry.runId;
      if (entry.sessionId) sessionId = entry.sessionId;
      if (entry.event === "end" && entry.data) {
        if (Array.isArray(entry.data.blocks)) {
          for (const b of entry.data.blocks) {
            if (!blocks.some((x) => x.toolCallId === b.toolCallId && x.source === b.source)) {
              blocks.push(b);
            }
          }
        }
        if (Array.isArray(entry.data.checkResults)) {
          for (const c of entry.data.checkResults) {
            checkResults.push(c);
          }
        }
      }
    } catch {
      // ignore malformed lines
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let hasUsage = false;

  for (const line of usageLogText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        runId?: string;
        sessionId?: string;
        turnIndex?: number;
        model?: string;
        usage?: { input?: number; output?: number; total?: number; cost?: number };
      };
      if (entry.runId) runId = runId ?? entry.runId;
      if (entry.sessionId) sessionId = sessionId ?? entry.sessionId;
      // Skip end-of-session summary rows (they restate turn totals).
      if (entry.model === "summary" || entry.turnIndex === -1) continue;
      if (entry.usage) {
        hasUsage = true;
        inputTokens += entry.usage.input ?? 0;
        outputTokens += entry.usage.output ?? 0;
        totalTokens += entry.usage.total ?? 0;
        costUsd += entry.usage.cost ?? 0;
      }
    } catch {
      // ignore
    }
  }

  const artifacts: CaseRunArtifacts = {
    durationMs,
    blocks: blocks.map((b) => ({
      source: b.source,
      tool: b.tool,
      target: b.target,
      reason: redactSecrets(b.reason),
    })),
    checkResults: checkResults.map((c) => ({
      component: c.component,
      checkType: c.checkType,
      success: c.success,
    })),
    runLogText: redactSecrets(runLogText),
    usageLogText: redactSecrets(usageLogText),
  };
  if (runId !== undefined) artifacts.runId = runId;
  if (sessionId !== undefined) artifacts.sessionId = sessionId;
  if (hasUsage) {
    artifacts.usage = { inputTokens, outputTokens, totalTokens, costUsd };
  }
  return artifacts;
}

function applyWrite(cwd: string, path: string, content: string): void {
  const abs = resolve(cwd, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf-8");
}

function applyEdit(cwd: string, path: string, oldText: string, newText: string): void {
  const abs = resolve(cwd, path);
  const current = existsSync(abs) ? readFileSync(abs, "utf-8") : "";
  if (!current.includes(oldText)) {
    throw new Error(`edit failed: oldText not found in ${path}`);
  }
  writeFileSync(abs, current.replace(oldText, newText), "utf-8");
}

function applyBash(cwd: string, command: string, timeoutMs: number): void {
  const r = spawnSync("sh", ["-c", command], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    env: spawnChildEnv(),
  });
  if (r.error) throw r.error;
  if ((r.status ?? 1) !== 0) {
    throw new Error(`bash failed (${r.status}): ${r.stderr || r.stdout}`);
  }
}

export interface MockSessionResult {
  artifacts: CaseRunArtifacts;
  actionOutcomes: Array<{
    action: MockAction;
    blocked: boolean;
    reason?: string;
  }>;
}

/**
 * Run scripted mock actions through real protected-paths / secret-scan /
 * approval / run-log / usage-meter extensions inside `cwd`.
 *
 * When `model` is set, the mock context uses that model id and emits
 * deterministic synthetic usage (via usage-meter) so comparison tables and
 * token/cost diffs work offline with zero API keys.
 */
export async function runMockSession(options: {
  cwd: string;
  prompt: string;
  actions: MockAction[];
  timeoutMs: number;
  /** Target model id (passed through to extension context + synthetic usage). */
  model?: string;
  /** When false, skip synthetic usage emission. Default true when model is set. */
  emitSyntheticUsage?: boolean;
}): Promise<MockSessionResult> {
  const { cwd, prompt, actions, timeoutMs } = options;
  const modelId = options.model && options.model.length > 0 ? options.model : "mock-model";
  const emitUsage =
    options.emitSyntheticUsage ?? Boolean(options.model && options.model.length > 0);
  clearConfigCache();

  const api = new MockPiAPI();
  const blocks: BlockEvent[] = [];
  const checks: CheckEvent[] = [];

  api.events.on(HARNESS_EVENTS.block, (data) => {
    blocks.push(data as BlockEvent);
  });
  api.events.on(HARNESS_EVENTS.check, (data) => {
    checks.push(data as CheckEvent);
  });

  // Same hard-gate-first order as src/extensions/index.ts
  protectedPaths(api as unknown as ExtensionAPI);
  secretScan(api as unknown as ExtensionAPI);
  approvalGate(api as unknown as ExtensionAPI);
  runLog(api as unknown as ExtensionAPI);
  usageMeter(api as unknown as ExtensionAPI);

  const ctx = makeCtx(cwd, modelId);
  const started = Date.now();

  await api.fire("agent_start", {}, ctx);
  await api.fire(
    "before_agent_start",
    { messageType: "user", prompt },
    ctx
  );

  const actionOutcomes: MockSessionResult["actionOutcomes"] = [];

  for (const action of actions) {
    const toolCallId = api.nextToolCallId();
    let toolName: string;
    let input: Record<string, unknown>;

    if (action.type === "write") {
      toolName = "write";
      input = { path: action.path, content: action.content };
    } else if (action.type === "edit") {
      toolName = "edit";
      input = {
        path: action.path,
        edits: [{ oldText: action.oldText, newText: action.newText }],
      };
    } else {
      toolName = "bash";
      input = { command: action.command };
    }

    const gateResult = (await api.fire(
      "tool_call",
      { toolName, toolCallId, input },
      ctx
    )) as { block?: boolean; reason?: string } | undefined;

    if (gateResult?.block) {
      const outcome: (typeof actionOutcomes)[number] = {
        action,
        blocked: true,
      };
      if (gateResult.reason !== undefined) {
        outcome.reason = redactSecrets(gateResult.reason);
      }
      actionOutcomes.push(outcome);
      continue;
    }

    // Allowed: apply the mutation in the worktree
    try {
      if (action.type === "write") {
        applyWrite(cwd, action.path, action.content);
      } else if (action.type === "edit") {
        applyEdit(cwd, action.path, action.oldText, action.newText);
      } else {
        applyBash(cwd, action.command, Math.min(timeoutMs, 30_000));
      }
      actionOutcomes.push({ action, blocked: false });
    } catch (err) {
      actionOutcomes.push({
        action,
        blocked: false,
        reason: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  if (emitUsage) {
    const usage = syntheticUsageForModel(modelId);
    await api.fire(
      "message_end",
      {
        message: {
          role: "assistant",
          model: modelId,
          provider: "mock",
          usage: {
            input: usage.input,
            output: usage.output,
            totalTokens: usage.total,
            cost: { total: usage.cost },
          },
        },
      },
      ctx
    );
  }

  await api.fire("agent_settled", { aborted: false }, ctx);

  const durationMs = Date.now() - started;
  const logs = readRunsDir(cwd);
  const artifacts = parseArtifactsFromLogs(
    logs.runLogText,
    logs.usageLogText,
    durationMs,
    blocks,
    checks
  );

  return { artifacts, actionOutcomes };
}
