import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import checksGate, { getLastChecksPass, resetChecksState } from "./checks-gate.js";
import budgetGate, { resetBudgetState } from "./budget-gate.js";
import handoffGate, { getLastHandoffReport, resetHandoffState } from "./handoff-gate.js";
import runLog from "./run-log.js";
import { HARNESS_EVENTS } from "./events.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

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

describe("handoff-gate extension", () => {
  let primary: string;
  let repo: string;
  const envKeys = [
    "PI_HARNESS_CONTAINED",
    "PI_HARNESS_RUN_ID",
    "PI_HARNESS_BRANCH",
    "PI_HARNESS_BASE_REF",
    "PI_HARNESS_REPO_ROOT",
    "PI_HARNESS_PROVENANCE",
    "PI_HARNESS_REFERENCE_TESTS",
    "PI_HARNESS_ALLOWED_PATHS",
  ] as const;
  const originalEnv: Record<string, string | undefined> = {};

  const writeHarness = (dir: string) => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }],
        checks: { maxRetries: 1, runOn: "settle" },
        runLog: { enabled: true, dir: ".pi/runs" },
      })
    );
  };

  beforeEach(() => {
    primary = realpathSync(mkdtempSync(join(tmpdir(), "handoff-gate-")));
    git(primary, "init");
    git(primary, "config", "user.email", "handoff@example.com");
    git(primary, "config", "user.name", "Handoff");
    writeFileSync(join(primary, "tracked.txt"), "v1\n");
    git(primary, "add", "tracked.txt");
    git(primary, "commit", "-m", "init");
    const wt = mkdtempSync(join(tmpdir(), "handoff-gate-wt-"));
    rmSync(wt, { recursive: true, force: true });
    git(primary, "worktree", "add", "-b", "agent/gateRun", wt, "HEAD");
    repo = realpathSync(wt);
    writeHarness(repo);
    clearConfigCache();
    resetChecksState();
    resetBudgetState();
    resetHandoffState();
    for (const key of envKeys) originalEnv[key] = process.env[key];
    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_RUN_ID = "gateRun";
    process.env.PI_HARNESS_BRANCH = "agent/gateRun";
    process.env.PI_HARNESS_BASE_REF = "HEAD";
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    clearConfigCache();
    resetChecksState();
    resetBudgetState();
    resetHandoffState();
    spawnSync("git", ["worktree", "remove", "--force", repo], { cwd: primary });
    rmSync(primary, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  function setup(options: { checkCode?: number; withBudget?: boolean; cwd?: string } = {}) {
    const handlers = new Map<string, Handler[]>();
    const events = createBus();
    const cwd = options.cwd ?? repo;
    if (options.checkCode) {
      writeFileSync(
        join(cwd, ".pi", "harness.json"),
        JSON.stringify({
          ...(JSON.parse(readFileSync(join(cwd, ".pi", "harness.json"), "utf-8")) as Record<string, unknown>),
          components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
        })
      );
      clearConfigCache();
    }
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      if (cmd === "git") {
        const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
        return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      }
      return { code: options.checkCode ?? 0, stdout: "", stderr: options.checkCode ? "FAIL" : "" };
    });
    const api = {
      on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
      registerCommand: vi.fn(),
      exec,
      events,
    };
    budgetGate(api as unknown as Parameters<typeof budgetGate>[0]);
    checksGate(api as unknown as Parameters<typeof checksGate>[0]);
    handoffGate(api as unknown as Parameters<typeof handoffGate>[0]);
    runLog(api as unknown as Parameters<typeof runLog>[0]);
    const ctx = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => true,
      abort: vi.fn(),
      ui: { notify: vi.fn() },
    };
    const emit = async (name: string, event: unknown = { entries: [] }) => {
      let last: unknown;
      let continued = false;
      for (const h of handlers.get(name) ?? []) {
        last = await h(event, ctx);
        if (name === "tool_call" && last && typeof last === "object" && (last as { block?: boolean }).block) {
          return last;
        }
        if (last && typeof last === "object" && (last as { continue?: boolean }).continue) continued = true;
      }
      if (continued) return { continue: true };
      return last;
    };
    return { emit, exec, events, ctx };
  }

  it("reuses checks-gate results on settle when the tree is unchanged", async () => {
    const h = setup({ checkCode: 0 });
    await h.emit("agent_start");
    writeFileSync(join(repo, "src", "a.ts"), "x\n");
    await h.emit("agent_before_settle");

    expect(getLastChecksPass()?.ran).toBe(true);
    const report = getLastHandoffReport();
    expect(report?.checksReused).toBe(true);
    expect(report?.status).toBe("dirty-worktree");
    expect(h.events).toBeDefined();
  });

  async function settleUntilHandoff(h: ReturnType<typeof setup>) {
    await h.emit("agent_start");
    writeFileSync(join(repo, "src", "a.ts"), "x\n");
    for (let i = 0; i < 4; i++) {
      const result = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;
      if (result?.continue) {
        await h.emit("agent_start");
        continue;
      }
      break;
    }
  }

  it("records blocked-at-handoff when checks fail after retries are exhausted", async () => {
    const h = setup({ checkCode: 1 });
    const failed: unknown[] = [];
    h.events.on(HARNESS_EVENTS.handoffFailed, (data) => failed.push(data));
    await settleUntilHandoff(h);

    const report = getLastHandoffReport();
    expect(report?.status).toBe("blocked-at-handoff");
    expect(report?.passed).toBe(false);
    expect(report?.checksFailed.length).toBeGreaterThan(0);
    expect(failed.length).toBeGreaterThan(0);
    expect(existsSync(join(repo, ".pi", "runs", "gateRun.handoff.json"))).toBe(true);
  });

  it("blocks git push when a ready handoff is stale after later file edits", async () => {
    git(repo, "add", ".pi/harness.json");
    git(repo, "commit", "-m", "harness");
    const h = setup({ checkCode: 0 });
    await h.emit("agent_start");
    await h.emit("agent_before_settle");

    const report = getLastHandoffReport();
    expect(report?.status).toBe("ready");
    expect(report?.passed).toBe(true);

    const allowed = await h.emit("tool_call", {
      toolName: "bash",
      toolCallId: "push-ready",
      input: { command: "git push origin agent/gateRun" },
    });
    expect(allowed).not.toEqual(expect.objectContaining({ block: true }));

    writeFileSync(join(repo, "tracked.txt"), "v2\n");
    const stale = await h.emit("tool_call", {
      toolName: "bash",
      toolCallId: "push-stale",
      input: { command: "git push origin agent/gateRun" },
    });
    expect(stale).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("stale") })
    );
  });

  it("blocks git push of the contained branch when handoff failed", async () => {
    const h = setup({ checkCode: 1 });
    await settleUntilHandoff(h);

    const result = await h.emit("tool_call", {
      toolName: "bash",
      toolCallId: "push-1",
      input: { command: "git push origin agent/gateRun" },
    });
    expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("handoff-gate") }));
  });

  it("writes a handoff-failed run-log event", async () => {
    const h = setup({ checkCode: 1 });
    await settleUntilHandoff(h);
    await h.emit("agent_settled", { aborted: false });

    const logFile = join(repo, ".pi", "runs", "gateRun.jsonl");
    expect(existsSync(logFile)).toBe(true);
    const events = readFileSync(logFile, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string });
    expect(events.map((e) => e.event)).toContain("handoff-failed");
  });

  it("emits budget-exceeded and does not start another checks retry", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        budget: { maxTurns: 1 },
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
        checks: { maxRetries: 2, runOn: "settle" },
      })
    );
    clearConfigCache();
    const h = setup({ checkCode: 1, withBudget: true });
    await h.emit("agent_start");
    writeFileSync(join(repo, "src", "a.ts"), "x\n");
    await h.emit("turn_start", { turnIndex: 0 });
    await h.emit("turn_start", { turnIndex: 1 });
    const settle = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;
    expect(settle?.continue).not.toBe(true);
    expect(getLastHandoffReport()?.status).toBe("budget-exceeded");
  });

  it("does not activate contained handoff from PI_HARNESS_CONTAINED on a primary checkout", async () => {
    writeHarness(primary);
    clearConfigCache();
    const h = setup({ checkCode: 0, cwd: primary });
    await h.emit("agent_start");
    writeFileSync(join(primary, "src", "a.ts"), "x\n");
    await h.emit("agent_before_settle");
    expect(getLastHandoffReport()).toBeNull();
    expect(existsSync(join(primary, ".pi", "runs", "gateRun.handoff.json"))).toBe(false);
  });

  it("reuses stamped launcher provenance after worktree config edits", async () => {
    const stamped = {
      harnessVersion: "9.9.9",
      baseRef: "HEAD",
      baseCommit: git(primary, "rev-parse", "HEAD").trim(),
      configSource: "trusted-repo" as const,
      effectiveConfigSha256: "c".repeat(64),
      evalSuiteSha256: "d".repeat(64),
    };
    process.env.PI_HARNESS_REPO_ROOT = primary;
    process.env.PI_HARNESS_PROVENANCE = JSON.stringify(stamped);
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ planDir: "tampered" }));
    clearConfigCache();
    const h = setup({ checkCode: 0 });
    await h.emit("agent_start");
    writeFileSync(join(repo, "src", "a.ts"), "x\n");
    await h.emit("agent_before_settle");
    const report = getLastHandoffReport();
    expect(report?.provenance.harnessVersion).toBe("9.9.9");
    expect(report?.provenance.effectiveConfigSha256).toBe("c".repeat(64));
    expect(report?.provenance.evalSuiteSha256).toBe("d".repeat(64));
    delete process.env.PI_HARNESS_REPO_ROOT;
    delete process.env.PI_HARNESS_PROVENANCE;
  });

  it("blocks in-session git push when a reference suite is configured even if repo checks pass", async () => {
    git(repo, "add", ".pi/harness.json");
    git(repo, "commit", "-m", "harness");
    process.env.PI_HARNESS_PROVENANCE = JSON.stringify({
      harnessVersion: "9.9.9",
      baseRef: "HEAD",
      baseCommit: git(primary, "rev-parse", "HEAD").trim(),
      configSource: "trusted-repo",
      effectiveConfigSha256: "c".repeat(64),
      referenceSuiteSha256: "e".repeat(64),
    });
    const h = setup({ checkCode: 0 });
    await h.emit("agent_start");
    await h.emit("agent_before_settle");

    const report = getLastHandoffReport();
    expect(report?.status).not.toBe("ready");
    expect(report?.passed).toBe(false);
    expect(report?.reason).toMatch(/reference tests/);

    const blocked = await h.emit("tool_call", {
      toolName: "bash",
      toolCallId: "push-ref",
      input: { command: "git push origin agent/gateRun" },
    });
    expect(blocked).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("handoff-gate") })
    );
  });

  it("blocks ready and git push when the diff leaves --allow-path", async () => {
    git(repo, "add", ".pi/harness.json");
    git(repo, "commit", "-m", "harness");
    process.env.PI_HARNESS_BASE_REF = git(repo, "rev-parse", "HEAD").trim();
    process.env.PI_HARNESS_ALLOWED_PATHS = JSON.stringify(["src/**"]);
    writeFileSync(join(repo, "outside.txt"), "nope\n");
    git(repo, "add", "outside.txt");
    git(repo, "commit", "-m", "outside");
    const h = setup({ checkCode: 0 });
    await h.emit("agent_start");
    await h.emit("agent_before_settle");

    const report = getLastHandoffReport();
    expect(report?.status).toBe("blocked-at-handoff");
    expect(report?.passed).toBe(false);
    expect(report?.disallowedPaths).toContain("outside.txt");

    const blocked = await h.emit("tool_call", {
      toolName: "bash",
      toolCallId: "push-allow",
      input: { command: "git push origin agent/gateRun" },
    });
    expect(blocked).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining("handoff-gate") })
    );
  });
});
