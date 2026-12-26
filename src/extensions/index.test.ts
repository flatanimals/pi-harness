/**
 * Integration test for handler ordering across all harness extensions.
 * Emulates Pi's tool_call dispatch: handlers run in registration order and
 * the first `{ block: true }` result wins.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import piHarness, { resetPiHarnessRegistrationForTests } from "./index.js";
import { resetBudgetState } from "./budget-gate.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function createHarness(repo: string, selectAnswer = "Approve this run") {
  const handlers: Array<{ name: string; handler: Handler }> = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.push({ name, handler }),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 1, stdout: "", stderr: "" }),
    events: { on: vi.fn(), emit: vi.fn() },
  };
  piHarness(api as unknown as Parameters<typeof piHarness>[0]);

  const ctx = {
    cwd: repo,
    isProjectTrusted: () => true,
    hasUI: true,
    abort: vi.fn(),
    ui: { select: vi.fn().mockResolvedValue(selectAnswer), notify: vi.fn(), editor: vi.fn() },
  };

  const emit = async (name: string, event: unknown) => {
    for (const h of handlers.filter((x) => x.name === name)) {
      const result = (await h.handler(event, ctx)) as { block?: boolean } | undefined;
      if (name === "tool_call" && result?.block) return result;
    }
    return undefined;
  };

  return { emit, ctx };
}

describe("extension ordering", () => {
  let repo: string;
  let originalCwd: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "harness-order-")));
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        approval: { mode: "required" },
        secretScan: { scanner: "builtin" },
        runLog: { enabled: false },
        usage: { enabled: false },
      })
    );
    originalCwd = process.cwd();
    process.chdir(repo);
    clearConfigCache();
    resetBudgetState();
    resetPiHarnessRegistrationForTests();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearConfigCache();
    resetBudgetState();
    rmSync(repo, { recursive: true, force: true });
  });

  it("blocks a protected-path write without asking for approval", async () => {
    const { emit, ctx } = createHarness(repo);
    await emit("agent_start", {});

    const result = await emit("tool_call", { toolName: "write", input: { path: ".env", content: "A=1" } });

    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("protected") }));
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("blocks a write containing a secret without asking for approval", async () => {
    const { emit, ctx } = createHarness(repo);
    await emit("agent_start", {});

    const result = await emit("tool_call", {
      toolName: "write",
      input: { path: "src/config.ts", content: `const key = "AKIA${"A".repeat(16)}";` },
    });

    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("secret-scan") }));
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("does not spend the run's approval on a blocked change", async () => {
    const { emit, ctx } = createHarness(repo);
    await emit("agent_start", {});

    await emit("tool_call", { toolName: "write", input: { path: ".env", content: "A=1" } });
    await emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: "x" } });

    // The only prompt is for the legitimate write, not the blocked one
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(ctx.ui.select).toHaveBeenCalledWith(expect.stringContaining("WRITE src/a.ts"), expect.any(Array));
  });

  it("blocks a protected-ref switch without asking for approval", async () => {
    const { emit, ctx } = createHarness(repo);
    ctx.hasUI = false;
    await emit("agent_start", {});

    const result = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "t-switch",
      input: { command: "git checkout main" },
    });

    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("ref-guard") }));
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("blocks a tool call after a budget trip without asking for approval", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        approval: { mode: "required" },
        secretScan: { scanner: "builtin" },
        runLog: { enabled: false },
        usage: { enabled: false },
        budget: { maxCostUsd: 0.01 },
      })
    );
    clearConfigCache();
    const { emit, ctx } = createHarness(repo);
    (ctx as { abort?: () => void }).abort = () => {};
    await emit("agent_start", {});
    await emit("message_end", {
      message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: 1 } } },
    });

    const result = await emit("tool_call", {
      toolName: "write",
      toolCallId: "w1",
      input: { path: "src/a.ts", content: "x" },
    });

    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("Budget gate") }));
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("asks for approval on a normal write", async () => {
    const { emit, ctx } = createHarness(repo);
    await emit("agent_start", {});

    const result = await emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: "x" } });

    expect(result).toBeUndefined();
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
  });

  it("registers harness handlers only once per process", async () => {
    const first = createHarness(repo);
    await first.emit("agent_start", {});
    const firstResult = await first.emit("tool_call", {
      toolName: "write",
      input: { path: ".env", content: "A=1" },
    });
    expect(firstResult).toEqual(expect.objectContaining({ block: true }));

    const handlers: Array<{ name: string; handler: Handler }> = [];
    const api = {
      on: (name: string, handler: Handler) => handlers.push({ name, handler }),
      registerCommand: vi.fn(),
      exec: vi.fn().mockResolvedValue({ code: 1, stdout: "", stderr: "" }),
      events: { on: vi.fn(), emit: vi.fn() },
    };
    piHarness(api as unknown as Parameters<typeof piHarness>[0]);
    expect(handlers).toEqual([]);
  });

  it("still blocks protected paths after the run was approved", async () => {
    const { emit } = createHarness(repo);
    await emit("agent_start", {});
    await emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: "x" } });

    const result = await emit("tool_call", { toolName: "bash", input: { command: "rm -rf .git" } });

    expect(result).toEqual(expect.objectContaining({ block: true }));
  });
});
