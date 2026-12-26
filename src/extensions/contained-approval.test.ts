/**
 * Integration tests for contained approval with the hard gates still registered.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import piHarness, { resetPiHarnessRegistrationForTests } from "./index.js";
import { resetBudgetState } from "./budget-gate.js";
import { createContainedWorktree, pruneContainedWorktrees } from "../run/worktree.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const ENV_KEYS = [
  "PI_HARNESS_CONTAINED",
  "PI_HARNESS_BRANCH",
  "PI_HARNESS_RUN_ID",
  "PI_HARNESS_PUSH_BRANCH",
] as const;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "run@example.com");
  git(root, "config", "user.name", "Run");
  writeFileSync(join(root, "tracked.txt"), "v1\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-m", "init");
}

function createHarness(cwd: string) {
  const handlers: Array<{ name: string; handler: Handler }> = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.push({ name, handler }),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 1, stdout: "", stderr: "" }),
    events: { on: vi.fn(), emit: vi.fn() },
  };
  piHarness(api as unknown as Parameters<typeof piHarness>[0]);

  const ctx = {
    cwd,
    isProjectTrusted: () => true,
    hasUI: false,
    abort: vi.fn(),
    ui: { select: vi.fn(), notify: vi.fn(), editor: vi.fn() },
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

describe("contained approval with hard gates", () => {
  let root: string;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "contained-gates-")));
    initRepo(root);
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    clearConfigCache();
    resetBudgetState();
    resetPiHarnessRegistrationForTests();
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    clearConfigCache();
    resetBudgetState();
    rmSync(root, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function startWorktree(runId: string, approvalMode: "contained" | "off" = "contained") {
    const created = createContainedWorktree(root, runId, "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error(created.error);
    mkdirSync(join(created.worktree.path, ".pi"), { recursive: true });
    writeFileSync(
      join(created.worktree.path, ".pi", "harness.json"),
      JSON.stringify({
        approval: { mode: approvalMode },
        budget: { maxCostUsd: 5, maxTurns: 50, maxWallClockMs: 1_800_000 },
        secretScan: { scanner: "builtin" },
        runLog: { enabled: false },
        usage: { enabled: false },
      })
    );
    process.env.PI_HARNESS_RUN_ID = runId;
    clearConfigCache();
    const harness = createHarness(created.worktree.path);
    await harness.emit("agent_start", {});
    return { ...harness, worktree: created.worktree };
  }

  it("allows ordinary writes when contained activation requirements are met", async () => {
    const { emit } = await startWorktree("gateok");
    const result = await emit("tool_call", {
      toolName: "write",
      toolCallId: "w1",
      input: { path: "src/a.ts", content: "export const n = 1;\n" },
    });
    expect(result).toBeUndefined();
  });

  it("still blocks protected-paths, secret-scan, and ref-guard in contained mode", async () => {
    const { emit } = await startWorktree("gateblock");

    const protectedWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "p1",
      input: { path: ".env", content: "A=1" },
    });
    expect(protectedWrite).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("protected") })
    );

    const harnessWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "p2",
      input: { path: ".pi/harness.json", content: "{}" },
    });
    expect(harnessWrite).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("protected") })
    );

    const rootHarnessEdit = await emit("tool_call", {
      toolName: "edit",
      toolCallId: "p3",
      input: { path: "harness.json", edits: [] },
    });
    expect(rootHarnessEdit).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("protected") })
    );

    const harnessBash = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "p4",
      input: { command: "rm -f .pi/harness.json" },
    });
    expect(harnessBash).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("protected") })
    );

    const secretWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "s1",
      input: { path: "src/config.ts", content: `const key = "AKIA${"A".repeat(16)}";` },
    });
    expect(secretWrite).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("secret-scan") })
    );

    const pushMain = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "r1",
      input: { command: "git push origin main" },
    });
    expect(pushMain).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("ref-guard") })
    );

    const merge = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "r2",
      input: { command: "git merge main" },
    });
    expect(merge).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("ref-guard") })
    );

    const publish = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "r3",
      input: { command: "npm publish" },
    });
    expect(publish).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("ref-guard") })
    );
  });

  it("blocks contained write and edit that escape the worktree", async () => {
    const { emit, worktree } = await startWorktree("gateescape");
    writeFileSync(join(root, "primary.txt"), "secret\n");
    symlinkSync(root, join(worktree.path, "outlink"));

    const absWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "e1",
      input: { path: join(root, "primary.txt"), content: "pwn\n" },
    });
    expect(absWrite).toEqual(expect.objectContaining({ block: true }));

    const relWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "e2",
      input: { path: "../outside.txt", content: "pwn\n" },
    });
    expect(relWrite).toEqual(expect.objectContaining({ block: true }));

    const linkEdit = await emit("tool_call", {
      toolName: "edit",
      toolCallId: "e3",
      input: { path: "outlink/primary.txt", edits: [] },
    });
    expect(linkEdit).toEqual(expect.objectContaining({ block: true }));

    const nested = await emit("tool_call", {
      toolName: "write",
      toolCallId: "e4",
      input: { path: "src/nested/new.ts", content: "export {};\n" },
    });
    expect(nested).toBeUndefined();
  });

  it("blocks contained git writes that target the primary checkout", async () => {
    const { emit } = await startWorktree("gategit");
    const add = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "g1",
      input: { command: `git -C ${root} add tracked.txt` },
    });
    expect(add).toEqual(expect.objectContaining({ block: true }));

    const commit = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "g2",
      input: { command: `git -C ${root} commit -m pwn` },
    });
    expect(commit).toEqual(expect.objectContaining({ block: true }));
  });

  it("allows git commit on the contained branch", async () => {
    const { emit } = await startWorktree("gatecommit");
    const result = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "git commit -m contained" },
    });
    expect(result).toBeUndefined();
  });

  it("keeps raw headless off sessions behind ref-guard", async () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        approval: { mode: "off" },
        secretScan: { scanner: "builtin" },
        runLog: { enabled: false },
        usage: { enabled: false },
      })
    );
    clearConfigCache();
    const { emit } = createHarness(root);
    await emit("agent_start", {});

    const write = await emit("tool_call", {
      toolName: "write",
      toolCallId: "w1",
      input: { path: "src/a.ts", content: "x" },
    });
    expect(write).toBeUndefined();

    const push = await emit("tool_call", {
      toolName: "bash",
      toolCallId: "p1",
      input: { command: "git push origin main" },
    });
    expect(push).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("ref-guard") })
    );
  });
});
