import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import checksGate from "./checks-gate.js";
import budgetGate, { resetBudgetState } from "./budget-gate.js";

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
    setCheckResult: (command, code, output = "") => checkResults.set(command, { code, output }),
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
        components: [{ name: "app", paths: ["src/**"], test: { command: "npm test" }, lint: { command: "npm run lint" } }],
        checks: { maxRetries: 2 },
      })
    );
    clearConfigCache();
    resetBudgetState();
  });

  afterEach(() => {
    clearConfigCache();
    resetBudgetState();
    rmSync(repo, { recursive: true, force: true });
  });

  it("runs checks for files changed during the run, in the session cwd", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    const result = await h.emit("agent_before_settle");

    expect(result).toBeUndefined();
    expect(h.exec).toHaveBeenCalledWith("sh", ["-c", "npm test"], expect.objectContaining({ cwd: repo }));
    expect(h.exec).toHaveBeenCalledWith("sh", ["-c", "npm run lint"], expect.objectContaining({ cwd: repo }));
  });

  it("does not run checks when nothing changed", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    await h.emit("agent_before_settle");
    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
  });

  it("ignores files that were already dirty and unchanged", async () => {
    write("src/a.ts", "before");
    const h = setup(repo);
    h.setDirty(["src/a.ts"]);
    await h.emit("agent_start");

    await h.emit("agent_before_settle");

    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
  });

  it("detects edits to files that were already dirty", async () => {
    write("src/a.ts", "before");
    const h = setup(repo);
    h.setDirty(["src/a.ts"]);
    await h.emit("agent_start");

    write("src/a.ts", "after");
    await h.emit("agent_before_settle");

    expect(h.exec).toHaveBeenCalledWith("sh", ["-c", "npm test"], expect.anything());
  });

  it("ignores changes in planDir and outside components", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("docs/plans/p.md", "plan");
    write("README.md", "readme");
    h.setDirty(["docs/plans/p.md", "README.md"]);

    await h.emit("agent_before_settle");

    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
  });

  it("sends redacted failures back and requests a continuation", async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);
    const token = `ghp_${"b".repeat(36)}`;
    h.setCheckResult("npm test", 1, `FAIL expected token ${token}`);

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
            test: { command: "npm test" },
            eval: { command: "npm run eval" },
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
    expect(h.exec).toHaveBeenCalledWith("sh", ["-c", "npm run eval"], expect.objectContaining({ cwd: repo }));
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
        components: [{ name: "app", paths: ["src/**"], eval: { command: "npm run eval" } }],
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
    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
  });

  it("does not run harness.json commands in an untrusted project", async () => {
    const h = setup(repo);
    h.ctx.isProjectTrusted = () => false;
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    const result = await h.emit("agent_before_settle");

    expect(result).toBeUndefined();
    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
    expect(h.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not trusted"), "warning");
  });

  it("does nothing when runOn is off", async () => {
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ components: [{ name: "app", paths: ["src/**"], test: { command: "npm test" } }], checks: { runOn: "off" } }));
    const h = setup(repo);
    await h.emit("agent_start");
    write("src/a.ts", "x");
    h.setDirty(["src/a.ts"]);

    expect(await h.emit("agent_before_settle")).toBeUndefined();
    expect(h.exec).not.toHaveBeenCalledWith("sh", expect.anything(), expect.anything());
  });

  it("does not request a continuation after a budget trip", async () => {
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        budget: { maxTurns: 1 },
        components: [{ name: "app", paths: ["src/**"], test: { command: "npm test" } }],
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
});

describe("checks-gate strict mode", () => {
  let repo: string;

  const configure = (strict: boolean | undefined, lint = "npm run lint") => {
    const checks: Record<string, unknown> = { maxRetries: 2 };
    if (strict !== undefined) checks["strict"] = strict;
    writeFileSync(
      join(repo, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "npm test" }, lint: { command: lint }, typecheck: { command: "npm run typecheck" } }],
        checks,
      })
    );
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { lint: "eslint ." } }));
    clearConfigCache();
  };

  const runSettled = async () => {
    const h = setup(repo);
    await h.emit("agent_start");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "x");
    h.setDirty(["src/a.ts"]);
    const result = await h.emit("agent_before_settle");
    const commands = h.exec.mock.calls.filter((c) => c[0] === "sh").map((c) => (c[1] as string[])[1]);
    return { result, commands };
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "checks-gate-strict-"));
    mkdirSync(join(repo, ".pi"), { recursive: true });
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it("runs the lint command as written when checks.strict is absent", async () => {
    configure(undefined);
    const { commands } = await runSettled();
    expect(commands).toContain("npm run lint");
  });

  it("runs the lint command as written when checks.strict is false", async () => {
    configure(false);
    const { commands } = await runSettled();
    expect(commands).toContain("npm run lint");
  });

  it("adds the linter's warnings-as-errors flag to the lint command when checks.strict is true", async () => {
    configure(true);
    const { commands } = await runSettled();
    expect(commands).toContain("npm run lint -- --max-warnings 0");
  });

  it("never changes the test or typecheck commands", async () => {
    configure(true);
    const { commands } = await runSettled();
    expect(commands).toContain("npm test");
    expect(commands).toContain("npm run typecheck");
  });

  it("requests a retry when the strict lint command fails", async () => {
    configure(true);
    const h = setup(repo);
    await h.emit("agent_start");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "x");
    h.setDirty(["src/a.ts"]);
    h.setCheckResult("npm run lint -- --max-warnings 0", 1, "ESLint found too many warnings (maximum: 0).");

    const result = (await h.emit("agent_before_settle")) as { continue?: boolean } | undefined;
    expect(result?.continue).toBe(true);
  });
});
