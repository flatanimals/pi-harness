import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import checksGate, { getLastChecksPass, resetChecksState } from "./checks-gate.js";
import budgetGate, { resetBudgetState } from "./budget-gate.js";
import { setActivePiChildEnv, setActiveRunChildEnv } from "../run/child-env.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function initRepo(repo: string): void {
  git(repo, "init");
  git(repo, "config", "user.email", "checks@example.com");
  git(repo, "config", "user.name", "Checks");
  writeFileSync(join(repo, "tracked.txt"), "v1\n");
  git(repo, "add", "tracked.txt", ".pi/harness.json");
  git(repo, "commit", "-m", "init");
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

interface Harness {
  emit: (name: string, event?: unknown) => Promise<unknown>;
  setDirty: (files: string[]) => void;
  setCheckResult: (command: string, code: number, output?: string) => void;
  exec: ReturnType<typeof vi.fn>;
  events: { emit: ReturnType<typeof vi.fn> };
  ctx: { cwd: string; hasUI: boolean; isProjectTrusted: () => boolean; ui: { notify: ReturnType<typeof vi.fn> } };
}

function setup(repo: string): Harness {
  const handlers = new Map<string, Handler>();
  let dirty: string[] = [];
  const checkResults = new Map<string, { code: number; output: string }>();

  const exec = vi.fn(async (cmd: string, args: string[]) => {
    if (cmd === "git") {
      return { code: 0, stdout: dirty.map((f) => ` M ${f}\0`).join(""), stderr: "" };
    }
    const r = checkResults.get(args[1]!) ?? { code: 0, output: "" };
    return { code: r.code, stdout: r.output, stderr: "" };
  });

  const events = { emit: vi.fn(), on: vi.fn() };
  const api = { on: (n: string, h: Handler) => handlers.set(n, h), registerCommand: vi.fn(), exec, events };
  checksGate(api as unknown as Parameters<typeof checksGate>[0]);

  const ctx = { cwd: repo, hasUI: true, isProjectTrusted: () => true, ui: { notify: vi.fn() } };
  return {
    emit: (name, event = { entries: [] }) => handlers.get(name)!(event, ctx),
    setDirty: (files) => {
      dirty = files;
    },
    setCheckResult: (command, code) => {
      const marker = command.includes("eval")
        ? ".fail-eval"
        : command.includes("lint")
          ? ".fail-lint"
          : ".fail-test";
      if (code === 0) rmSync(join(repo, marker), { force: true });
      else writeFileSync(join(repo, marker), "fail\n");
    },
    exec,
    events,
    ctx,
  };
}

describe("checks-gate extension", () => {
  let repo: string;

  const write = (file: string, content: string) => {
    mkdirSync(join(repo, file, ".."), { recursive: true });
    writeFileSync(join(repo, file), content);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "checks-gate-"));
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [
          { name: "app", paths: ["src/**"], test: { command: "test ! -f .fail-test" }, lint: { command: "test ! -f .fail-lint" } },
        ],
        checks: { maxRetries: 2 },
      })
    );
    initRepo(repo);
    clearConfigCache();
    resetBudgetState();
  });

  afterEach(() => {
    clearConfigCache();
    resetBudgetState();
    resetChecksState();
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
    rmSync(repo, { recursive: true, force: true });
  });

  it("runs checks for files changed during the run, in the session cwd", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    const result = await h.emit("agent_before_settle");

    expect(result).toBeUndefined();
    expect(getLastChecksPass()?.results.map((r) => r.checkType)).toEqual(["test", "lint"]);
  });

  it("does not run checks when nothing changed", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    await h.emit("agent_before_settle");
    expect(getLastChecksPass()?.ran).not.toBe(true);
  });

  it("ignores files that were already dirty and unchanged", async () => {
    write("src/a.ts", "before");
    const h = setup(repo);
    h.setDirty(["src/a.ts"]);
    await h.emit("agent_start");

    await h.emit("agent_before_settle");

    expect(getLastChecksPass()?.ran).not.toBe(true);
  });

  it("detects edits to files that were already dirty", async () => {
    write("src/a.ts", "before");
    const h = setup(repo);
    h.setDirty(["src/a.ts"]);
    await h.emit("agent_start");

    write("src/a.ts", "after");
    await h.emit("agent_before_settle");

    expect(getLastChecksPass()?.results.some((r) => r.checkType === "test")).toBe(true);
  });

  it("ignores changes in planDir and outside components", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("docs/plans/p.md", "plan");
    write("README.md", "readme");
    h.setDirty(["docs/plans/p.md", "README.md"]);

    await h.emit("agent_before_settle");

    expect(getLastChecksPass()?.ran).not.toBe(true);
  });

  it("sends redacted failures back and requests a continuation", async () => {
    const token = `ghp_${"b".repeat(36)}`;
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [
          {
            name: "app",
            paths: ["src/**"],
            test: { command: `echo FAIL expected token ${token}; exit 1` },
          },
        ],
        checks: { maxRetries: 2 },
      })
    );
    clearConfigCache();
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    const result = (await h.emit("agent_before_settle")) as { continue: boolean; entries: Array<{ content: string }> };
    expect(result.continue).toBe(true);
    const content = result.entries[0]!.content;
    expect(content).toContain("app test failed");
    expect(content).not.toContain(token);
    expect(content).toContain("[REDACTED]");
  });

  it("enforces maxRetries across continuations within one task", async () => {
    const h = setup(repo);
    h.setCheckResult("npm test", 1, "FAIL");
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    const outcomes: boolean[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;
      outcomes.push(result?.continue === true);
      if (!result?.continue) break;
      await h.emit("agent_start"); // the continuation is a new low-level run
      write("src/a.ts", `attempt ${attempt}`);
    }

    expect(outcomes).toEqual([true, true, false]);
  });

  it("starts a fresh retry budget for the next task", async () => {
    const h = setup(repo);
    h.setCheckResult("npm test", 1, "FAIL");
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);
    await h.emit("agent_before_settle");
    await h.emit("agent_start");
    await h.emit("agent_before_settle");
    await h.emit("agent_settled", { aborted: false });

    await h.emit("agent_start");
    write("src/a.ts", "new task edit");
    const result = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;

    expect(result?.continue).toBe(true);
  });

  it("reports each check result on pi.events", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);
    h.setCheckResult("npm run lint", 1);

    await h.emit("agent_before_settle");

    expect(h.events.emit).toHaveBeenCalledWith("pi-harness:check", { component: "app", checkType: "test", success: true });
    expect(h.events.emit).toHaveBeenCalledWith("pi-harness:check", { component: "app", checkType: "lint", success: false });
  });

  it("runs components[].eval with other checks and retries on failure", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [
          {
            name: "app",
            paths: ["src/**"],
            test: { command: "test ! -f .fail-test" },
            eval: { command: "test ! -f .fail-eval" },
          },
        ],
        checks: { maxRetries: 2 },
      })
    );
    clearConfigCache();

    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);
    h.setCheckResult("npm run eval", 1, "EVAL FAIL");

    const first = (await h.emit("agent_before_settle")) as { continue: boolean; entries: Array<{ content: string }> };
    expect(first.continue).toBe(true);
    expect(first.entries[0]!.content).toContain("app eval failed");
    expect(getLastChecksPass()?.results.some((r) => r.checkType === "eval" && !r.success)).toBe(true);
    expect(h.events.emit).toHaveBeenCalledWith("pi-harness:check", { component: "app", checkType: "eval", success: false });

    await h.emit("agent_start");
    write("src/a.ts", "fixed");
    h.setCheckResult("npm run eval", 0);
    const second = await h.emit("agent_before_settle");
    expect(second).toBeUndefined();
    expect(h.events.emit).toHaveBeenCalledWith("pi-harness:check", { component: "app", checkType: "eval", success: true });
  });

  it("does not run components[].eval in an untrusted project", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], eval: { command: "test ! -f .fail-eval" } }],
        checks: { maxRetries: 2 },
      })
    );
    clearConfigCache();

    const h = setup(repo);
    h.ctx.isProjectTrusted = () => false;
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    expect(await h.emit("agent_before_settle")).toBeUndefined();
    expect(getLastChecksPass()?.ran).not.toBe(true);
  });

  it("does not run harness.json commands in an untrusted project", async () => {
    const h = setup(repo);
    h.ctx.isProjectTrusted = () => false;
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    const result = await h.emit("agent_before_settle");

    expect(result).toBeUndefined();
    expect(getLastChecksPass()?.ran).not.toBe(true);
    expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not trusted"), "warning");
  });

  it("does nothing when runOn is off", async () => {
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ components: [{ name: "app", paths: ["src/**"], test: { command: "test ! -f .fail-test" } }], checks: { runOn: "off" } }));
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    expect(await h.emit("agent_before_settle")).toBeUndefined();
    expect(getLastChecksPass()?.ran).not.toBe(true);
  });

  it("does not request a continuation after a budget trip", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        budget: { maxTurns: 1 },
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
        checks: { maxRetries: 2, runOn: "settle" },
      })
    );
    clearConfigCache();

    const handlers = new Map<string, Handler[]>();
    let dirty: string[] = [];
    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "git") {
        return { code: 0, stdout: dirty.map((f) => ` M ${f}\0`).join(""), stderr: "" };
      }
      return { code: 1, stdout: "FAIL", stderr: "" };
    });
    const api = {
      on: (n: string, h: Handler) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
      registerCommand: vi.fn(),
      exec,
      events: { emit: vi.fn(), on: vi.fn() },
    };
    budgetGate(api as unknown as Parameters<typeof budgetGate>[0]);
    checksGate(api as unknown as Parameters<typeof checksGate>[0]);
    const ctx = {
      cwd: repo,
      hasUI: true,
      isProjectTrusted: () => true,
      abort: vi.fn(),
      ui: { notify: vi.fn() },
    };
    const emit = async (name: string, event: unknown = { entries: [] }) => {
      let last: unknown;
      for (const h of handlers.get(name) ?? []) last = await h(event, ctx);
      return last;
    };

    await emit("agent_start");
    write("src/a.ts", "x");
    dirty = ["src/a.ts"];
    await emit("turn_start", { turnIndex: 0 });
    await emit("turn_start", { turnIndex: 1 });

    const result = (await emit("agent_before_settle")) as { continue?: boolean } | undefined;
    expect(result?.continue).not.toBe(true);
  });

  it("does not leak OPENAI_API_KEY into an in-session check unless allowlisted", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    const originalContained = process.env.PI_HARNESS_CONTAINED;
    const originalMode = process.env.PI_HARNESS_ENV_MODE;
    const originalAllow = process.env.PI_HARNESS_ENV_ALLOW;
    process.env.OPENAI_API_KEY = "sk-in-session";
    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_ENV_MODE = "allowlist";
    process.env.PI_HARNESS_ENV_ALLOW = "[]";
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
    try {
      writeFileSync(
        join(repo, ".pi", "harness.json"),
        JSON.stringify({
          components: [{ name: "app", paths: ["src/**"], test: { command: 'test -z "$OPENAI_API_KEY"' } }],
          checks: { maxRetries: 1 },
        })
      );
      clearConfigCache();
      const h = setup(repo);
      await h.emit("agent_start");
      write("src/a.ts", "x");
      expect(await h.emit("agent_before_settle")).toBeUndefined();
      expect(getLastChecksPass()?.results[0]?.success).toBe(true);

      process.env.PI_HARNESS_ENV_ALLOW = JSON.stringify(["OPENAI_API_KEY"]);
      setActiveRunChildEnv(undefined);
      setActivePiChildEnv(undefined);
      writeFileSync(
        join(repo, ".pi", "harness.json"),
        JSON.stringify({
          components: [
            { name: "app", paths: ["src/**"], test: { command: 'test "$OPENAI_API_KEY" = "sk-in-session"' } },
          ],
          checks: { maxRetries: 1 },
        })
      );
      clearConfigCache();
      const allowed = setup(repo);
      await allowed.emit("agent_start");
      write("src/a.ts", "y");
      expect(await allowed.emit("agent_before_settle")).toBeUndefined();
      expect(getLastChecksPass()?.results[0]?.success).toBe(true);
    } finally {
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
      if (originalContained === undefined) delete process.env.PI_HARNESS_CONTAINED;
      else process.env.PI_HARNESS_CONTAINED = originalContained;
      if (originalMode === undefined) delete process.env.PI_HARNESS_ENV_MODE;
      else process.env.PI_HARNESS_ENV_MODE = originalMode;
      if (originalAllow === undefined) delete process.env.PI_HARNESS_ENV_ALLOW;
      else process.env.PI_HARNESS_ENV_ALLOW = originalAllow;
      setActiveRunChildEnv(undefined);
      setActivePiChildEnv(undefined);
    }
  });
});

describe("checks-gate strict mode", () => {
  let repo: string;

  const configure = (strict: boolean | undefined, lint = "npm run lint") => {
    const checks: Record<string, unknown> = { maxRetries: 2 };
    if (strict !== undefined) checks["strict"] = strict;
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "true" }, lint: { command: lint }, typecheck: { command: "true" } }],
        checks,
      })
    );
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { lint: "eslint ." } }));
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(
      join(repo, "node_modules", ".bin", "eslint"),
      "#!/bin/sh\nprintf '%s\\n' \"$@\" > lint-args.txt\n",
      { mode: 0o755 }
    );
    if (!existsSync(join(repo, ".git"))) initRepo(repo);
    clearConfigCache();
  };

  const runSettled = async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "x");
    h.setDirty(["src/a.ts"]);
    const result = await h.emit("agent_before_settle");
    const lintArgs = existsSync(join(repo, "lint-args.txt"))
      ? readFileSync(join(repo, "lint-args.txt"), "utf-8").trim().split("\n").filter(Boolean)
      : [];
    return { result, lintArgs };
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "checks-gate-strict-"));
    mkdirSync(join(repo, ".pi"), { recursive: true });
  });

  afterEach(() => {
    clearConfigCache();
    resetChecksState();
    rmSync(repo, { recursive: true, force: true });
  });

  it("runs the lint command as written when checks.strict is absent", async () => {
    configure(undefined);
    const { lintArgs } = await runSettled();
    expect(lintArgs).toEqual(["."]);
  });

  it("runs the lint command as written when checks.strict is false", async () => {
    configure(false);
    const { lintArgs } = await runSettled();
    expect(lintArgs).toEqual(["."]);
  });

  it("adds the linter's warnings-as-errors flag to the lint command when checks.strict is true", async () => {
    configure(true);
    const { lintArgs } = await runSettled();
    expect(lintArgs).toEqual([".", "--max-warnings", "0"]);
  });

  it("never changes the test or typecheck commands", async () => {
    configure(true);
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({
      components: [{ name: "app", paths: ["src/**"], test: { command: "printf test > test-ran.txt" }, lint: { command: "npm run lint" }, typecheck: { command: "printf typecheck > typecheck-ran.txt" } }],
      checks: { maxRetries: 2, strict: true },
    }));
    clearConfigCache();
    await runSettled();
    expect(readFileSync(join(repo, "test-ran.txt"), "utf-8")).toBe("test");
    expect(readFileSync(join(repo, "typecheck-ran.txt"), "utf-8")).toBe("typecheck");
  });

  it("requests a retry when the strict lint command fails", async () => {
    configure(true);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { lint: "exit 1" } }));
    const h = setup(repo);
    await h.emit("agent_start");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "x");
    h.setDirty(["src/a.ts"]);

    const result = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;
    expect(result?.continue).toBe(true);
  });
});
