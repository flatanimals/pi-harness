import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import usageMeter from "./usage-meter.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function createBus() {
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  return {
    on(channel: string, fn: (data: unknown) => void) {
      listeners.set(channel, [...(listeners.get(channel) ?? []), fn]);
      return () => {};
    },
    emit(channel: string, data: unknown) {
      for (const fn of listeners.get(channel) ?? []) fn(data);
    },
  };
}

function setup(repo: string) {
  const handlers = new Map<string, Handler[]>();
  const events = createBus();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: vi.fn(),
    events,
  };
  usageMeter(api as unknown as Parameters<typeof usageMeter>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn() } };
  const emit = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) await h(event, ctx);
  };
  return { emit, ctx, events };
}

const assistant = (input: number, output: number, cost: number) => ({
  message: { role: "assistant", model: "m", provider: "p", usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } },
});

describe("usage-meter extension", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "usage-meter-"));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it("sums usage across continuations within one task", async () => {
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(100, 10, 0.01));
    await emit("agent_start"); // continuation
    await emit("message_end", assistant(200, 20, 0.02));
    await emit("agent_settled", { aborted: false });

    const summary = String(ctx.ui.notify.mock.calls.at(-1)![0]);
    expect(summary).toContain("input=300");
    expect(summary).toContain("output=30");
  });

  it("starts fresh totals for the next task", async () => {
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(100, 10, 0.01));
    await emit("agent_settled", { aborted: false });

    await emit("agent_start");
    await emit("message_end", assistant(5, 1, 0));
    await emit("agent_settled", { aborted: false });

    const summary = String(ctx.ui.notify.mock.calls.at(-1)![0]);
    expect(summary).toContain("input=5 ");
  });

  it("writes usage JSONL under the session cwd", async () => {
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(1, 1, 0));
    await emit("agent_settled", { aborted: false });

    const dir = join(repo, ".pi", "runs");
    const file = readdirSync(dir).find((f) => f.endsWith(".usage.jsonl"))!;
    const lines = readFileSync(join(dir, file), "utf-8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2); // one turn + summary
    const turn = JSON.parse(lines[0]!) as { runId: string; sessionId: string; model: string; provider: string };
    expect(turn.runId).toBeTruthy();
    expect(turn.sessionId).toBe(turn.runId);
    expect(turn.model).toBe("m");
    expect(turn.provider).toBe("p");
  });

  describe("blocked outcome", () => {
    const readTools = () => {
      const dir = join(repo, ".pi", "runs");
      const file = readdirSync(dir).find((f) => f.endsWith(".usage.jsonl"))!;
      return readFileSync(join(dir, file), "utf-8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { tools: Array<{ toolCallId: string; outcome: string }> })
        .flatMap((r) => r.tools);
    };

    const runToolCalls = async (
      h: ReturnType<typeof setup>,
      between: () => void
    ) => {
      await h.emit("agent_start");
      await h.emit("message_end", assistant(10, 10, 0));
      for (const id of ["blocked-1", "ok-1", "rejected-1", "approved-1"]) {
        await h.emit("tool_execution_start", { toolCallId: id, toolName: "write", args: {} });
      }
      between();
      await h.emit("tool_execution_end", { toolCallId: "ok-1", toolName: "write", result: "done", isError: false });
      await h.emit("message_end", assistant(10, 10, 0));
      await h.emit("agent_settled", { aborted: false });
    };

    it("marks calls blocked by a gate or not approved as 'blocked'", async () => {
      const h = setup(repo);
      await runToolCalls(h, () => {
        h.events.emit("pi-harness:block", { source: "protected-paths", toolCallId: "blocked-1", tool: "write", target: ".env", reason: "x" });
        h.events.emit("pi-harness:approval", { toolCallId: "rejected-1", tool: "write", target: "a", decision: "rejected" });
        h.events.emit("pi-harness:approval", { toolCallId: "approved-1", tool: "write", target: "b", decision: "approved" });
      });

      const outcomes = Object.fromEntries(readTools().map((t) => [t.toolCallId, t.outcome]));
      expect(outcomes).toEqual({ "blocked-1": "blocked", "ok-1": "ok", "rejected-1": "blocked", "approved-1": "ok" });
    });

    it("forgets blocked calls at the next task", async () => {
      const h = setup(repo);
      await runToolCalls(h, () => {
        h.events.emit("pi-harness:block", { source: "secret-scan", toolCallId: "blocked-1", tool: "write", target: "a", reason: "x" });
      });
      rmSync(join(repo, ".pi"), { recursive: true });

      await runToolCalls(h, () => {});

      expect(readTools().every((t) => t.outcome === "ok")).toBe(true);
    });
  });

  it("attributes tools from the real Pi turn sequence", async () => {
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("turn_start", { turnIndex: 0 });
    await emit("message_end", assistant(40, 20, 0.04));
    await emit("tool_execution_start", {
      toolCallId: "read-1",
      toolName: "read",
      args: { path: "src/a.ts" },
    });
    await emit("tool_execution_end", {
      toolCallId: "read-1",
      toolName: "read",
      result: "export const a = 1;\n",
      isError: false,
    });
    await emit("tool_result", {
      toolCallId: "read-1",
      toolName: "read",
      content: [{ type: "text", text: "export const a = 1;\n" }],
      isError: false,
    });
    await emit("tool_execution_start", {
      toolCallId: "bash-1",
      toolName: "bash",
      args: { command: "npm test" },
    });
    await emit("tool_execution_end", {
      toolCallId: "bash-1",
      toolName: "bash",
      result: "ok\n",
      isError: false,
    });
    await emit("turn_end", {
      turnIndex: 0,
      message: assistant(40, 20, 0.04).message,
      toolResults: [],
    });
    await emit("turn_start", { turnIndex: 1 });
    await emit("message_end", assistant(50, 10, 0.02));
    await emit("turn_end", {
      turnIndex: 1,
      message: assistant(50, 10, 0.02).message,
      toolResults: [],
    });
    await emit("agent_settled", { aborted: false });

    const summary = String(ctx.ui.notify.mock.calls.at(-1)![0]);
    expect(summary).not.toContain("(no tool calls)");
    expect(summary).toContain("read");
    expect(summary).toContain("bash");
    expect(summary).toContain("calls=1");
    expect(summary).not.toContain("Top 5 costly calls:\n  (none)");
  });

  it("records nothing when usage is disabled", async () => {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ usage: { enabled: false } }));
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(1, 1, 0));
    await emit("agent_settled", { aborted: false });

    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(existsSync(join(repo, ".pi", "runs"))).toBe(false);
  });
});
