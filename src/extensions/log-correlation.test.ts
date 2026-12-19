/**
 * Verifies run-log and usage-meter share runId / sessionId / model metadata
 * for the same task so the two JSONL streams can be joined.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import runLog from "./run-log.js";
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

function setupBoth(repo: string) {
  const handlers = new Map<string, Handler[]>();
  const events = createBus();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" }),
    events,
  };
  // Same registration order as extensions/index.ts
  runLog(api as unknown as Parameters<typeof runLog>[0]);
  usageMeter(api as unknown as Parameters<typeof usageMeter>[0]);

  const ctx = {
    cwd: repo,
    isProjectTrusted: () => true,
    hasUI: true,
    ui: { notify: vi.fn() },
    sessionManager: { getSessionId: () => "session-from-pi" },
    model: { id: "ctx-model", provider: "ctx-provider" },
  };
  const emit = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) await h(event, ctx);
  };
  return { emit, ctx };
}

function readRunLog(repo: string): Array<Record<string, unknown>> {
  const dir = join(repo, ".pi", "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".usage.jsonl"))
    .flatMap((f) => readFileSync(join(dir, f), "utf-8").trim().split("\n"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function readUsage(repo: string): Array<Record<string, unknown>> {
  const dir = join(repo, ".pi", "runs");
  if (!existsSync(dir)) return [];
  const file = readdirSync(dir).find((f) => f.endsWith(".usage.jsonl"));
  if (!file) return [];
  return readFileSync(join(dir, file), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("run-log / usage-meter correlation", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "log-correlation-"));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it("shares runId, sessionId, and model/provider across both logs", async () => {
    const { emit } = setupBoth(repo);
    await emit("agent_start");
    await emit("message_end", {
      message: {
        role: "assistant",
        model: "gpt-test",
        provider: "openai",
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    });
    await emit("agent_settled", { aborted: false });

    const runEntries = readRunLog(repo);
    const usageEntries = readUsage(repo).filter((e) => e["model"] !== "summary");

    expect(runEntries.map((e) => e["event"])).toEqual(["start", "end"]);
    expect(usageEntries.length).toBeGreaterThanOrEqual(1);

    const start = runEntries[0]!;
    const end = runEntries[1]!;
    const usage = usageEntries[0]!;

    expect(start["runId"]).toBe(end["runId"]);
    expect(start["sessionId"]).toBe("session-from-pi");
    expect(usage["runId"]).toBe(start["runId"]);
    expect(usage["sessionId"]).toBe(start["sessionId"]);
    expect(usage["model"]).toBe("gpt-test");
    expect(usage["provider"]).toBe("openai");
    expect((end["data"] as Record<string, unknown>)["model"]).toBe("gpt-test");
    expect((end["data"] as Record<string, unknown>)["provider"]).toBe("openai");
  });

  it("allocates a new runId for the next task while keeping Pi sessionId", async () => {
    const { emit } = setupBoth(repo);

    await emit("agent_start");
    await emit("message_end", {
      message: {
        role: "assistant",
        model: "m1",
        provider: "p1",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    });
    await emit("agent_settled", { aborted: false });

    await emit("agent_start");
    await emit("message_end", {
      message: {
        role: "assistant",
        model: "m2",
        provider: "p2",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    });
    await emit("agent_settled", { aborted: false });

    const starts = readRunLog(repo).filter((e) => e["event"] === "start");
    const usageTurns = readUsage(repo).filter((e) => e["model"] !== "summary");

    expect(starts).toHaveLength(2);
    expect(starts[0]!["runId"]).not.toBe(starts[1]!["runId"]);
    expect(starts[0]!["sessionId"]).toBe("session-from-pi");
    expect(starts[1]!["sessionId"]).toBe("session-from-pi");
    expect(usageTurns[0]!["runId"]).toBe(starts[0]!["runId"]);
    expect(usageTurns[1]!["runId"]).toBe(starts[1]!["runId"]);
  });
});
