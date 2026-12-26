import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import budgetGate, {
  getBudgetSnapshot,
  isBudgetExceeded,
  registerBudgetSettleFence,
  resetBudgetState,
} from "./budget-gate.js";
import checksGate from "./checks-gate.js";
import { HARNESS_EVENTS } from "./events.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const ENV_KEYS = [
  "PI_HARNESS_CONTAINED",
  "PI_HARNESS_MAX_COST_USD",
  "PI_HARNESS_MAX_TURNS",
  "PI_HARNESS_MAX_WALL_CLOCK_MS",
] as const;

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

function setup(repo: string, hasUI: boolean, withChecks = false) {
  const handlers = new Map<string, Handler[]>();
  const events = createBus();
  const abort = vi.fn();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" }),
    events,
  };
  budgetGate(api as unknown as Parameters<typeof budgetGate>[0]);
  if (withChecks) {
    checksGate(api as unknown as Parameters<typeof checksGate>[0]);
    registerBudgetSettleFence(api as unknown as Parameters<typeof registerBudgetSettleFence>[0]);
  }
  const ctx = {
    cwd: repo,
    isProjectTrusted: () => true,
    hasUI,
    abort,
    ui: { notify: vi.fn() },
  };
  const emit = async (name: string, event: unknown = {}) => {
    let last: unknown;
    for (const h of handlers.get(name) ?? []) {
      last = await h(event, ctx);
      if (name === "tool_call" && last && typeof last === "object" && (last as { block?: boolean }).block) {
        return last;
      }
    }
    return last;
  };
  return { emit, ctx, events, abort };
}

const assistant = (cost: number) => ({
  message: {
    role: "assistant",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
  },
});

describe("budget-gate extension", () => {
  let repo: string;
  const savedEnv: Record<string, string | undefined> = {};

  const writeConfig = (budget: Record<string, unknown>) => {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ budget, usage: { enabled: false } }));
    clearConfigCache();
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "budget-gate-"));
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetBudgetState();
    clearConfigCache();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetBudgetState();
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("leaves interactive sessions unlimited when budgets are omitted", async () => {
    const { emit, abort } = setup(repo, true);
    await emit("agent_start");
    await emit("turn_start", { turnIndex: 0 });
    await emit("message_end", assistant(99));
    const result = await emit("tool_call", { toolName: "read", toolCallId: "t1", input: { path: "a.ts" } });

    expect(result).toBeUndefined();
    expect(isBudgetExceeded()).toBe(false);
    expect(abort).not.toHaveBeenCalled();
    expect(getBudgetSnapshot().resolved).toEqual({});
  });

  it("logs the resolved budget at run start", async () => {
    writeConfig({ maxCostUsd: 2, maxTurns: 4 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { emit } = setup(repo, false);
    await emit("agent_start");
    expect(log.mock.calls.some((c) => String(c[0]).includes("maxCostUsd=2") && String(c[0]).includes("maxTurns=4"))).toBe(
      true
    );
    log.mockRestore();
  });

  it("trips when cost reaches maxCostUsd exactly", async () => {
    writeConfig({ maxCostUsd: 1 });
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");
    await emit("message_end", assistant(1));
    expect(isBudgetExceeded()).toBe(true);
    expect(getBudgetSnapshot().exceededBudget).toBe("maxCostUsd");
    expect(abort).toHaveBeenCalled();
  });

  it("allows maxTurns turns and trips before the next turn starts", async () => {
    writeConfig({ maxTurns: 2 });
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");
    await emit("turn_start", { turnIndex: 0 });
    expect(isBudgetExceeded()).toBe(false);
    await emit("turn_start", { turnIndex: 1 });
    expect(isBudgetExceeded()).toBe(false);
    expect(getBudgetSnapshot().used.turns).toBe(2);

    await emit("turn_start", { turnIndex: 2 });
    expect(isBudgetExceeded()).toBe(true);
    expect(getBudgetSnapshot().exceededBudget).toBe("maxTurns");
    expect(getBudgetSnapshot().used.turns).toBe(2);
    expect(abort).toHaveBeenCalled();
  });

  it("trips independently on maxCostUsd and blocks the next tool_call", async () => {
    writeConfig({ maxCostUsd: 1 });
    const { emit, abort, events } = setup(repo, false);
    const trips: unknown[] = [];
    events.on(HARNESS_EVENTS.budget, (data) => trips.push(data));

    await emit("agent_start");
    const observed = await emit("message_end", assistant(1.5));
    expect(observed).toBeUndefined();
    expect(isBudgetExceeded()).toBe(true);
    expect(abort).toHaveBeenCalled();

    const blocked = await emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "ls" } });
    expect(blocked).toEqual(
      expect.objectContaining({ block: true, terminate: true, reason: expect.stringContaining("cost budget exceeded") })
    );
    expect(trips).toEqual([expect.objectContaining({ budget: "maxCostUsd" })]);
    expect(getBudgetSnapshot().used.costUsd).toBe(1.5);
  });

  it("trips independently on maxTurns", async () => {
    writeConfig({ maxTurns: 1 });
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");
    await emit("turn_start", { turnIndex: 0 });
    expect(isBudgetExceeded()).toBe(false);

    await emit("turn_start", { turnIndex: 1 });
    expect(isBudgetExceeded()).toBe(true);
    expect(getBudgetSnapshot().exceededBudget).toBe("maxTurns");
    expect(abort).toHaveBeenCalled();

    const blocked = await emit("tool_call", { toolName: "read", toolCallId: "t2", input: { path: "a.ts" } });
    expect(blocked).toEqual(expect.objectContaining({ block: true, terminate: true }));
  });

  it("trips independently on maxWallClockMs", async () => {
    writeConfig({ maxWallClockMs: 50 });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");
    vi.setSystemTime(new Date("2026-01-01T00:00:00.050Z"));
    await emit("turn_start", { turnIndex: 0 });

    expect(isBudgetExceeded()).toBe(true);
    expect(getBudgetSnapshot().exceededBudget).toBe("maxWallClockMs");
    expect(abort).toHaveBeenCalled();
  });

  it("trips independently on maxToolRetries", async () => {
    writeConfig({ maxToolRetries: 1 });
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");

    await emit("tool_execution_end", { toolName: "bash", toolCallId: "a", isError: true, result: "fail" });
    await emit("tool_execution_end", { toolName: "bash", toolCallId: "b", isError: true, result: "fail" });
    expect(isBudgetExceeded()).toBe(false);
    expect(getBudgetSnapshot().used.toolRetries["bash"]).toBe(1);

    const blocked = await emit("tool_call", { toolName: "bash", toolCallId: "c", input: { command: "false" } });
    expect(blocked).toEqual(
      expect.objectContaining({
        block: true,
        terminate: true,
        reason: expect.stringContaining("tool retry budget exceeded"),
      })
    );
    expect(getBudgetSnapshot().exceededBudget).toBe("maxToolRetries");
    expect(abort).toHaveBeenCalled();
  });

  it("aborts when a limit is hit and no further tool call arrives", async () => {
    writeConfig({ maxCostUsd: 0.01 });
    const { emit, abort } = setup(repo, false);
    await emit("agent_start");
    await emit("message_end", assistant(1));
    expect(abort).toHaveBeenCalled();
    const settle = await emit("agent_before_settle", { entries: [] });
    expect(settle).toEqual({ continue: false });
  });

  it("lets launcher env override harness.json", async () => {
    writeConfig({ maxCostUsd: 9, maxTurns: 40, maxWallClockMs: 9000 });
    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_MAX_COST_USD = "1";
    process.env.PI_HARNESS_MAX_TURNS = "3";
    process.env.PI_HARNESS_MAX_WALL_CLOCK_MS = "500";
    const { emit } = setup(repo, false);
    await emit("agent_start");
    expect(getBudgetSnapshot().resolved).toEqual({
      maxCostUsd: 1,
      maxTurns: 3,
      maxWallClockMs: 500,
    });
  });

  it("applies contained defaults so cost/turns/wall-clock are never unlimited", async () => {
    process.env.PI_HARNESS_CONTAINED = "1";
    const { emit } = setup(repo, false);
    await emit("agent_start");
    expect(getBudgetSnapshot().resolved).toEqual({
      maxCostUsd: 5,
      maxTurns: 50,
      maxWallClockMs: 1_800_000,
    });
  });

  it("observation handlers do not return a block result", async () => {
    writeConfig({ maxTurns: 1 });
    const { emit } = setup(repo, false);
    await emit("agent_start");
    expect(await emit("turn_start", { turnIndex: 0 })).toBeUndefined();
    expect(await emit("message_end", assistant(0))).toBeUndefined();
    expect(await emit("tool_execution_end", { toolName: "read", toolCallId: "r", isError: false })).toBeUndefined();
  });

  it("stops checks-gate from requesting another continuation after a budget trip", async () => {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        budget: { maxTurns: 1 },
        components: [{ name: "app", paths: ["src/**"], test: { command: "npm test" } }],
        checks: { maxRetries: 2, runOn: "settle" },
      })
    );
    clearConfigCache();

    const { emit, ctx } = setup(repo, true, true);
    ctx.abort = vi.fn();
    await emit("agent_start");
    await emit("turn_start", { turnIndex: 0 });
    await emit("turn_start", { turnIndex: 1 });
    expect(isBudgetExceeded()).toBe(true);

    const settle = await emit("agent_before_settle", { entries: [] });
    expect(settle).toEqual({ continue: false });
    expect((settle as { continue?: boolean } | undefined)?.continue).not.toBe(true);
  });
});
