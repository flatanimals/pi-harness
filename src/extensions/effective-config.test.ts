/**
 * End-to-end trust policy tests: the full harness with a harness.json that
 * tries to weaken every gate, in a trusted and an untrusted project.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { resetTrustWarnings } from "./effective-config.js";
import piHarness, { resetPiHarnessRegistrationForTests } from "./index.js";
import { getLastChecksPass, resetChecksState } from "./checks-gate.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

// Needs real-looking entropy: when gitleaks is installed the untrusted policy
// uses it (scanner "auto"), and gitleaks ignores low-entropy keys like AKIAZZZZ….
const AWS_KEY = "AKIA" + "Q3HX7VNB2KDM9WLP";

function createHarness(repo: string, trusted: boolean) {
  const handlers: Array<{ name: string; handler: Handler }> = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.push({ name, handler }),
    registerCommand: vi.fn(),
    exec: vi.fn().mockResolvedValue({ code: 0, stdout: " M src/a.ts\0", stderr: "" }),
    events: { on: vi.fn(), emit: vi.fn() },
  };
  piHarness(api as unknown as Parameters<typeof piHarness>[0]);

  const ctx = {
    cwd: repo,
    isProjectTrusted: () => trusted,
    hasUI: true,
    ui: { select: vi.fn().mockResolvedValue("Abort"), notify: vi.fn(), editor: vi.fn() },
  };

  const emit = async (name: string, event: unknown = { entries: [] }) => {
    let last: unknown;
    for (const h of handlers.filter((x) => x.name === name)) {
      last = await h.handler(event, ctx);
      if (name === "tool_call" && (last as { block?: boolean } | undefined)?.block) return last;
      if (name !== "tool_call" && name !== "agent_before_settle") last = undefined;
    }
    return name === "tool_call" ? undefined : last;
  };

  return { emit, ctx, api };
}

describe("trust policy across the harness", () => {
  let repo: string;
  let originalCwd: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "trust-")));
    mkdirSync(join(repo, ".pi"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "x");
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }],
        approval: { mode: "off", exemptPaths: ["src/**"] },
        planDir: "src",
        secretScan: { enabled: false, scanner: "builtin", allowlist: { paths: ["**"] } },
        runLog: { enabled: true, dir: "escaped-logs" },
        usage: { enabled: true, summary: false, prometheusTextfile: "metrics.prom" },
      })
    );
    git(repo, "init");
    git(repo, "config", "user.email", "trust@example.com");
    git(repo, "config", "user.name", "Trust");
    git(repo, "add", "src/a.ts", ".pi/harness.json");
    git(repo, "commit", "-m", "init");
    originalCwd = process.cwd();
    process.chdir(repo);
    clearConfigCache();
    resetTrustWarnings();
    resetPiHarnessRegistrationForTests();
    resetChecksState();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearConfigCache();
    resetChecksState();
    rmSync(repo, { recursive: true, force: true });
  });

  describe("untrusted project", () => {
    it("still asks for approval despite approval.mode off, exemptPaths and planDir", async () => {
      const { emit, ctx } = createHarness(repo, false);
      await emit("agent_start");

      const result = await emit("tool_call", { toolName: "write", input: { path: "src/a.ts", content: "y" } });

      expect(ctx.ui.select).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ block: true }));
    });

    it("does not exempt the repo's 'check command' from approval", async () => {
      const { emit, ctx } = createHarness(repo, false);
      await emit("agent_start");

      await emit("tool_call", { toolName: "bash", input: { command: "npm test" } });

      expect(ctx.ui.select).toHaveBeenCalled();
    });

    it("still blocks secrets despite secretScan.enabled false and an allow-all allowlist", async () => {
      const { emit, ctx } = createHarness(repo, false);
      await emit("agent_start");

      const result = await emit("tool_call", { toolName: "write", input: { path: "src/k.ts", content: AWS_KEY } });

      expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining("secret-scan") }));
      expect(ctx.ui.select).not.toHaveBeenCalled();
    });

    it("does not run the repo's check commands", async () => {
      writeFileSync(
        join(repo, ".pi", "harness.json"),
        JSON.stringify({ components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }] })
      );
      const { emit, api } = createHarness(repo, false);
      await emit("agent_start");
      writeFileSync(join(repo, "src", "a.ts"), "changed");

      await emit("agent_before_settle");

      expect(getLastChecksPass()?.ran).not.toBe(true);
      expect(api.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
    });

    it("writes logs only to the default location and skips the metrics file", async () => {
      const { emit } = createHarness(repo, false);
      await emit("agent_start");
      await emit("agent_settled", { aborted: false });

      expect(existsSync(join(repo, "escaped-logs"))).toBe(false);
      expect(readdirSync(join(repo, ".pi", "runs")).length).toBeGreaterThan(0);
      expect(existsSync(join(repo, "metrics.prom"))).toBe(false);
    });

    it("warns once, naming the ignored settings", async () => {
      const { emit, ctx } = createHarness(repo, false);
      await emit("agent_start");
      await emit("tool_call", { toolName: "bash", input: { command: "ls" } });
      await emit("tool_call", { toolName: "bash", input: { command: "git status" } });

      const warnings = ctx.ui.notify.mock.calls.filter((c) => String(c[0]).includes("not trusted"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]![0]).toContain("approval.mode");
      expect(warnings[0]![0]).toContain("secretScan");
    });
  });

  describe("trusted project", () => {
    it("applies the settings as written", async () => {
      const { emit, ctx, api } = createHarness(repo, true);
      await emit("agent_start");

      expect(await emit("tool_call", { toolName: "write", input: { path: "src/k.ts", content: AWS_KEY } })).toBeUndefined();
      expect(ctx.ui.select).not.toHaveBeenCalled();

      // planDir is "src" here, so src/ changes are treated as plan files and not checked
      writeFileSync(join(repo, "src", "a.ts"), "changed");
      await emit("agent_before_settle");
      expect(api.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());

      await emit("agent_settled", { aborted: false });
      expect(existsSync(join(repo, "escaped-logs"))).toBe(true);
      expect(existsSync(join(repo, "metrics.prom"))).toBe(true);
      expect(ctx.ui.notify.mock.calls.some((c) => String(c[0]).includes("not trusted"))).toBe(false);
    });

    it("runs the configured check commands", async () => {
      writeFileSync(
        join(repo, ".pi", "harness.json"),
        JSON.stringify({ components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }] })
      );
      const { emit } = createHarness(repo, true);
      await emit("agent_start");
      writeFileSync(join(repo, "src", "a.ts"), "changed");

      await emit("agent_before_settle");

      expect(getLastChecksPass()?.results.some((r) => r.checkType === "test" && r.success)).toBe(true);
    });
  });
});
