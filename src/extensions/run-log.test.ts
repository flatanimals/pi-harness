import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import { HARNESS_EVENTS } from "./events.js";
import runLog from "./run-log.js";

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

function setup(repo: string, gitStdout = "") {
  // Pi supports several handlers per event; run them all in order
  const handlers = new Map<string, Handler[]>();
  const events = createBus();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 0, stdout: gitStdout, stderr: "" }),
    events,
  };
  runLog(api as unknown as Parameters<typeof runLog>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: false };
  const emit = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) await h(event, ctx);
  };
  return { emit, events, api };
}

function readEntries(repo: string): Array<{ event: string; runId: string; sessionId: string; data: Record<string, unknown> }> {
  const dir = join(repo, ".pi", "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf-8").trim().split("\n"))
    .map((line) => JSON.parse(line));
}

describe("run-log extension", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "run-log-"));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it("writes a start and end entry per run under the session cwd", async () => {
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("agent_settled", { aborted: false });

    const entries = readEntries(repo);
    expect(entries.map((e) => e.event)).toEqual(["start", "end"]);
    expect(entries[0]!.runId).toBe(entries[1]!.runId);
    expect(entries[0]!.sessionId).toBe(entries[1]!.sessionId);
    expect(entries[0]!.sessionId).toBe(entries[0]!.runId);
    expect(entries[0]!.data["cwd"]).toBe(repo);
    expect(entries[0]!.data["sessionId"]).toBe(entries[0]!.sessionId);
  });

  it("records model and provider from assistant messages", async () => {
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("message_end", {
      message: { role: "assistant", model: "gpt-test", provider: "openai", usage: { input: 1, output: 1 } },
    });
    await emit("agent_settled", { aborted: false });

    const end = readEntries(repo).find((e) => e.event === "end")!;
    expect(end.data["model"]).toBe("gpt-test");
    expect(end.data["provider"]).toBe("openai");
  });

  it("treats continuations within a task as one run", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.check, { component: "app", checkType: "test", success: false });
    await emit("agent_start"); // continuation
    events.emit(HARNESS_EVENTS.check, { component: "app", checkType: "test", success: true });
    await emit("agent_settled", { aborted: false });

    const entries = readEntries(repo);
    expect(entries.map((e) => e.event)).toEqual(["start", "end"]);
    expect(entries[1]!.data["checkResults"]).toHaveLength(2);
  });

  it("records approval decisions, blocks and check results from pi.events", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");

    events.emit(HARNESS_EVENTS.approval, { tool: "write", target: "src/a.ts", decision: "approved" });
    events.emit(HARNESS_EVENTS.block, { source: "protected-paths", tool: "write", target: ".env", reason: "protected" });
    events.emit(HARNESS_EVENTS.check, { component: "app", checkType: "test", success: false });
    await emit("agent_settled", { aborted: false });

    const end = readEntries(repo).find((e) => e.event === "end")!;
    expect(end.data["approvalDecisions"]).toEqual([expect.objectContaining({ target: "src/a.ts", decision: "approved", timestamp: expect.any(String) })]);
    expect(end.data["blocks"]).toEqual([expect.objectContaining({ source: "protected-paths", target: ".env" })]);
    expect(end.data["checkResults"]).toEqual([expect.objectContaining({ component: "app", checkType: "test", success: false })]);
  });

  it("records write attempts that reached execution", async () => {
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("tool_call", { toolName: "edit", input: { path: "src/a.ts" } });
    await emit("tool_call", { toolName: "read", input: { path: "src/b.ts" } });
    await emit("agent_settled", { aborted: false });

    const end = readEntries(repo).find((e) => e.event === "end")!;
    expect(end.data["writeAttempts"]).toEqual([expect.objectContaining({ tool: "edit", path: "src/a.ts" })]);
  });

  it("parses changed files from git status -z (including renames)", async () => {
    const { emit, api } = setup(repo, " M src/a.ts\0R  new.ts\0old.ts\0?? x y.txt\0");
    await emit("agent_start");
    await emit("agent_settled", { aborted: true });

    expect(api.exec).toHaveBeenCalledWith("git", expect.arrayContaining(["-z"]), { cwd: repo });
    const end = readEntries(repo).find((e) => e.event === "end")!;
    expect(end.data["changedFiles"]).toEqual(["src/a.ts", "new.ts", "x y.txt"]);
    expect(end.data["aborted"]).toBe(true);
  });

  it("starts each run with fresh state", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.check, { component: "app", checkType: "lint", success: true });
    await emit("agent_settled", { aborted: false });

    await emit("agent_start");
    await emit("agent_settled", { aborted: false });

    const ends = readEntries(repo).filter((e) => e.event === "end");
    expect(ends).toHaveLength(2);
    expect(ends[1]!.data["checkResults"]).toEqual([]);
  });

  it("ignores events outside a run and does not write an end entry without a start", async () => {
    const { emit, events } = setup(repo);
    events.emit(HARNESS_EVENTS.check, { component: "app", checkType: "lint", success: true });
    await emit("agent_settled", { aborted: false });

    expect(readEntries(repo)).toEqual([]);
  });

  it("records the resolved budget at start and a budget-exceeded event", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.budget, {
      budget: "maxTurns",
      reason: "turn budget exceeded (maxTurns=1, used=2)",
      totals: { costUsd: 0.2, turns: 2, wallClockMs: 15, toolRetries: {} },
    });
    await emit("agent_settled", { aborted: true });

    const entries = readEntries(repo);
    expect(entries.map((e) => e.event)).toEqual(["start", "budget-exceeded", "end"]);
    expect(entries[0]!.data["budget"]).toEqual(expect.any(Object));
    expect(entries[1]!.data).toEqual(
      expect.objectContaining({
        budget: "maxTurns",
        reason: expect.stringContaining("turn budget exceeded"),
        totals: expect.objectContaining({ turns: 2 }),
      })
    );
    expect(entries[2]!.data["budgetExceeded"]).toEqual(expect.objectContaining({ budget: "maxTurns" }));
  });

  it("records an approval-blocked event for headless approval decisions", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.approval, {
      toolCallId: "w1",
      tool: "write",
      target: "src/a.ts",
      decision: "blocked-headless",
    });
    await emit("agent_settled", { aborted: false });

    const entries = readEntries(repo);
    expect(entries.map((e) => e.event)).toEqual(["start", "approval-blocked", "end"]);
    expect(entries[1]!.data).toEqual(
      expect.objectContaining({ tool: "write", target: "src/a.ts", decision: "blocked-headless" })
    );
  });

  it("records a containment-blocked event with missing requirements", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.containment, {
      missing: ["linked-worktree"],
      tool: "write",
      target: "src/a.ts",
      reason: "contained mode is not active",
      branch: "main",
      linkedWorktree: false,
    });
    await emit("agent_settled", { aborted: false });

    const entries = readEntries(repo);
    expect(entries.map((e) => e.event)).toEqual(["start", "containment-blocked", "end"]);
    expect(entries[1]!.data).toEqual(
      expect.objectContaining({
        missing: ["linked-worktree"],
        tool: "write",
        target: "src/a.ts",
      })
    );
    expect(entries[2]!.data["containmentBlocked"]).toEqual(
      expect.objectContaining({ missing: ["linked-worktree"] })
    );
  });

  it("records handoff and handoff-failed events", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    events.emit(HARNESS_EVENTS.handoff, {
      status: "ready",
      passed: true,
      branch: "agent/run",
      checksReused: true,
      checksFailed: [],
      evalsFailed: [],
      budgetRemaining: { cost: 4 },
    });
    await emit("agent_settled", { aborted: false });
    expect(readEntries(repo).map((e) => e.event)).toEqual(["start", "handoff", "end"]);

    await emit("agent_start");
    events.emit(HARNESS_EVENTS.handoffFailed, {
      status: "blocked-at-handoff",
      passed: false,
      branch: "agent/run",
      reason: "checks failed",
      checksReused: false,
      checksFailed: [{ component: "app", checkType: "test", success: false }],
      evalsFailed: [],
      budgetRemaining: {},
    });
    await emit("agent_settled", { aborted: false });
    const failed = readEntries(repo).filter((e) => e.event === "handoff-failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data["status"]).toBe("blocked-at-handoff");
  });

  it("writes nothing when runLog is disabled", async () => {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ runLog: { enabled: false } }));
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("agent_settled", { aborted: false });

    expect(readEntries(repo)).toEqual([]);
  });

  it("redacts secrets in logged entries", async () => {
    const { emit, events } = setup(repo);
    await emit("agent_start");
    const key = `ghp_${"a".repeat(36)}`;
    events.emit(HARNESS_EVENTS.approval, { tool: "bash", target: `curl -H "Authorization: ${key}"`, decision: "approved" });
    await emit("agent_settled", { aborted: false });

    const raw = readFileSync(join(repo, ".pi", "runs", readdirSync(join(repo, ".pi", "runs"))[0]!), "utf-8");
    expect(raw).not.toContain(key);
    expect(raw).toContain("[REDACTED]");
  });
});
