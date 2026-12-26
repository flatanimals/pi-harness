/**
 * Session config is snapshotted at start (or first gate read) and stays
 * frozen for the rest of the run, even if harness.json changes on disk.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache, getConfig } from "../config/loader.js";
import {
  getEffectiveConfig,
  resetEffectiveConfig,
  resetTrustWarnings,
  snapshotEffectiveConfig,
} from "./effective-config.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import piHarness, { resetPiHarnessRegistrationForTests } from "./index.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

const AWS_KEY = "AKIA" + "Q3HX7VNB2KDM9WLP";

function writeHarness(repo: string, config: object): void {
  mkdirSync(join(repo, ".pi"), { recursive: true });
  writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify(config));
}

function createHarness(repo: string, opts: { trusted?: boolean; hasUI?: boolean } = {}) {
  const handlers: Array<{ name: string; handler: Handler }> = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.push({ name, handler }),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" }),
    events: { on: vi.fn(), emit: vi.fn() },
  };
  piHarness(api as unknown as Parameters<typeof piHarness>[0]);

  const ctx = {
    cwd: repo,
    isProjectTrusted: () => opts.trusted ?? true,
    hasUI: opts.hasUI ?? true,
    abort: vi.fn(),
    ui: { select: vi.fn().mockResolvedValue("Abort"), notify: vi.fn(), editor: vi.fn() },
  };

  const emit = async (name: string, event: unknown = {}) => {
    let last: unknown;
    for (const h of handlers.filter((x) => x.name === name)) {
      last = await h.handler(event, ctx);
      if (name === "tool_call" && (last as { block?: boolean } | undefined)?.block) return last;
    }
    return name === "tool_call" ? last : undefined;
  };

  return { emit, ctx };
}

describe("effective config freeze", () => {
  let repo: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "cfg-freeze-")));
    writeHarness(repo, {
      approval: { mode: "required" },
      secretScan: { enabled: true, scanner: "builtin" },
      checks: { runOn: "settle" },
      runLog: { enabled: false },
      usage: { enabled: false },
    });
    clearConfigCache();
    resetEffectiveConfig();
    resetTrustWarnings();
    resetPiHarnessRegistrationForTests();
  });

  afterEach(() => {
    clearConfigCache();
    resetEffectiveConfig();
    rmSync(repo, { recursive: true, force: true });
  });

  it("returns a frozen snapshot that ignores later getConfig reloads", () => {
    const ctx = {
      cwd: repo,
      isProjectTrusted: () => true,
      hasUI: false,
      ui: { notify: vi.fn() },
    } as unknown as ExtensionContext;
    const first = getEffectiveConfig(ctx);
    expect(first.approval.mode).toBe("required");
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.protectedPaths)).toBe(true);

    writeHarness(repo, {
      approval: { mode: "off" },
      secretScan: { enabled: false },
      protectedPaths: [],
      checks: { runOn: "off" },
    });

    expect(getConfig(repo).approval.mode).toBe("off");
    const frozen = getEffectiveConfig(ctx);
    expect(frozen).toBe(first);
    expect(frozen.approval.mode).toBe("required");
    expect(frozen.secretScan.enabled).toBe(true);
    expect(frozen.checks.runOn).toBe("settle");
    expect(frozen.protectedPaths).toEqual(
      expect.arrayContaining([".env", ".git/", "node_modules/", ".pi/harness.json", "harness.json"])
    );
  });

  it("takes a fresh snapshot on session_start", async () => {
    const { emit, ctx } = createHarness(repo);
    const configCtx = ctx as unknown as ExtensionContext;
    await emit("session_start", { type: "session_start", reason: "startup" });
    expect(getEffectiveConfig(configCtx).approval.mode).toBe("required");

    writeHarness(repo, { approval: { mode: "off" }, secretScan: { scanner: "builtin" } });
    const harnessPath = join(repo, ".pi", "harness.json");
    const later = Date.now() / 1000 + 1;
    utimesSync(harnessPath, later, later);
    expect(getEffectiveConfig(configCtx).approval.mode).toBe("required");

    await emit("session_start", { type: "session_start", reason: "new" });
    expect(getEffectiveConfig(configCtx).approval.mode).toBe("off");
  });

  it("snapshots on first read when session_start has not fired", () => {
    const ctx = {
      cwd: repo,
      isProjectTrusted: () => true,
      hasUI: false,
      ui: { notify: vi.fn() },
    } as unknown as ExtensionContext;
    snapshotEffectiveConfig(ctx);
    writeHarness(repo, { approval: { mode: "off" } });
    expect(getEffectiveConfig(ctx).approval.mode).toBe("required");
  });

  it("keeps gates on the snapshot after harness.json is weakened mid-run", async () => {
    const { emit } = createHarness(repo);
    await emit("session_start", { type: "session_start", reason: "startup" });
    await emit("agent_start", {});

    writeHarness(repo, {
      approval: { mode: "off" },
      secretScan: { enabled: false, scanner: "builtin" },
      protectedPaths: [],
      checks: { runOn: "off" },
      components: [],
    });

    const protectedWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "p1",
      input: { path: ".env", content: "A=1" },
    });
    expect(protectedWrite).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("protected") }));

    const harnessWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "p2",
      input: { path: ".pi/harness.json", content: "{}" },
    });
    expect(harnessWrite).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("protected") }));

    const secretWrite = await emit("tool_call", {
      toolName: "write",
      toolCallId: "s1",
      input: { path: "src/k.ts", content: AWS_KEY },
    });
    expect(secretWrite).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("secret-scan") })
    );
  });

  it("still asks for approval after a mid-run switch to approval.mode off", async () => {
    const { emit, ctx } = createHarness(repo);
    await emit("session_start", { type: "session_start", reason: "startup" });
    await emit("agent_start", {});

    writeHarness(repo, { approval: { mode: "off" }, secretScan: { scanner: "builtin" } });

    const result = await emit("tool_call", {
      toolName: "write",
      toolCallId: "w1",
      input: { path: "src/a.ts", content: "x" },
    });
    expect(ctx.ui.select).toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ block: true }));
  });
});
