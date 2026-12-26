import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { parseRunArgs, runContained, RUN_EXIT } from "./run.js";
import { createContainedWorktree, pruneContainedWorktrees } from "../run/worktree.js";

const BIN = resolve(__dirname, "../../bin/pi-harness.mjs");

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "run@example.com");
  git(root, "config", "user.name", "Run");
  writeFileSync(join(root, "tracked.txt"), "v1\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-m", "init");
}

describe("parseRunArgs", () => {
  it("parses launcher flags", () => {
    const options = parseRunArgs([
      "--prompt",
      "do the thing",
      "--base-ref",
      "main",
      "--push-branch",
      "--max-cost",
      "2.5",
      "--max-turns",
      "9",
      "--max-wall-clock",
      "30s",
    ]);
    expect(options).toEqual(
      expect.objectContaining({
        prompt: "do the thing",
        baseRef: "main",
        pushBranch: true,
        maxCostUsd: 2.5,
        maxTurns: 9,
        maxWallClockMs: 30_000,
      })
    );
  });

  it("parses prune", () => {
    expect(parseRunArgs(["prune"]).prune).toBe(true);
  });
});

describe("pi-harness run", () => {
  let root: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-run-"));
    initRepo(root);
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), JSON.stringify({}));
    clearConfigCache();
    logs = [];
    errors = [];
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    clearConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  const io = () => ({
    cwd: root,
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
    generateRunId: () => "testrunid",
    checkPiOnPath: () => true,
  });

  it("creates a named-branch worktree, logs the default budget, and keeps agent/<runId>", async () => {
    let seenCwd = "";
    let seenEnv: NodeJS.ProcessEnv = {};
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        seenCwd = session.cwd;
        seenEnv = session.env;
        expect(existsSync(session.cwd)).toBe(true);
        const branch = git(session.cwd, "rev-parse", "--abbrev-ref", "HEAD").trim();
        expect(branch).toBe("agent/testrunid");
        writeFileSync(join(session.cwd, "done.txt"), "ok\n");
        git(session.cwd, "add", "done.txt");
        git(session.cwd, "commit", "-m", "work");
        return { stdout: "", stderr: "", code: 0 };
      },
    });

    expect(code).toBe(RUN_EXIT.success);
    expect(seenCwd).not.toBe(root);
    expect(seenEnv.PI_HARNESS_CONTAINED).toBe("1");
    expect(seenEnv.PI_HARNESS_RUN_ID).toBe("testrunid");
    expect(seenEnv.PI_HARNESS_BRANCH).toBe("agent/testrunid");
    expect(seenEnv.PI_HARNESS_MAX_COST_USD).toBe("5");
    expect(seenEnv.PI_HARNESS_MAX_TURNS).toBe("50");
    expect(seenEnv.PI_HARNESS_MAX_WALL_CLOCK_MS).toBe("1800000");
    expect(seenEnv.PI_HARNESS_PUSH_BRANCH).toBe("0");
    expect(logs.some((l) => l.includes("budget maxCostUsd=5 maxTurns=50 maxWallClockMs=1800000"))).toBe(
      true
    );
    expect(existsSync(seenCwd)).toBe(false);
    expect(git(root, "branch", "--list", "agent/testrunid")).toContain("agent/testrunid");
    expect(git(root, "log", "-1", "--pretty=%s", "agent/testrunid").trim()).toBe("work");
  });

  it("lets CLI budget flags override harness.json", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({ budget: { maxCostUsd: 9, maxTurns: 40, maxWallClockMs: 9000 } })
    );
    clearConfigCache();
    let timeoutMs = 0;
    const code = await runContained(
      ["--prompt", "hello", "--max-cost", "1", "--max-turns", "3", "--max-wall-clock", "500"],
      {
        ...io(),
        runPi: async (session) => {
          timeoutMs = session.timeoutMs;
          expect(session.env.PI_HARNESS_MAX_COST_USD).toBe("1");
          expect(session.env.PI_HARNESS_MAX_TURNS).toBe("3");
          expect(session.env.PI_HARNESS_MAX_WALL_CLOCK_MS).toBe("500");
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );
    expect(code).toBe(RUN_EXIT.success);
    expect(timeoutMs).toBe(500);
    expect(logs.some((l) => l.includes("budget maxCostUsd=1 maxTurns=3 maxWallClockMs=500"))).toBe(true);
  });

  it("leaves a dirty worktree on disk and marks handoff incomplete", async () => {
    let worktreePath = "";
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        worktreePath = session.cwd;
        writeFileSync(join(session.cwd, "uncommitted.txt"), "dirty\n");
        return { stdout: "", stderr: "", code: 0 };
      },
    });

    expect(code).toBe(RUN_EXIT.dirtyWorktree);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, "uncommitted.txt"))).toBe(true);
    expect(errors.some((l) => l.includes("handoff incomplete"))).toBe(true);
    expect(errors.some((l) => l.includes(worktreePath))).toBe(true);
    expect(errors.some((l) => l.includes("uncommitted.txt"))).toBe(true);
    expect(git(root, "log", "-1", "--pretty=%s", "agent/testrunid").trim()).toBe("init");
  });

  it("does not push by default and pushes only agent/<runId> with --push-branch", async () => {
    const remote = mkdtempSync(join(tmpdir(), "pi-run-remote-"));
    git(remote, "init", "--bare");
    git(root, "remote", "add", "origin", remote);

    const local = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(local).toBe(RUN_EXIT.success);
    const remoteBranches = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(remoteBranches.stdout).not.toContain("agent/testrunid");

    const pushed = await runContained(["--prompt", "hello", "--push-branch"], {
      ...io(),
      generateRunId: () => "pushrun",
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(pushed).toBe(RUN_EXIT.success);
    const after = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(after.stdout).toContain("agent/pushrun");
    expect(after.stdout).not.toContain("main");
    expect(after.stdout).not.toContain("master");

    rmSync(remote, { recursive: true, force: true });
  });

  it("rejects --strict-config as an unknown flag", () => {
    expect(() => parseRunArgs(["--prompt", "x", "--strict-config"])).toThrow(/Unknown argument/);
  });

  it("returns budgetExceeded when the in-session budget gate trips", async () => {
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(
          join(session.cwd, ".pi", "runs", "testruni.jsonl"),
          `${JSON.stringify({
            event: "budget-exceeded",
            data: {
              budget: "maxCostUsd",
              reason: "cost budget exceeded (maxCostUsd=5, used=6)",
              totals: { costUsd: 6, turns: 2, wallClockMs: 10, toolRetries: {} },
            },
          })}\n`
        );
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.budgetExceeded);
    expect(errors.some((l) => l.includes("budget exceeded (maxCostUsd)"))).toBe(true);
  });

  it("returns budgetExceeded when the Pi session times out", async () => {
    const code = await runContained(["--prompt", "hello", "--max-wall-clock", "50"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 124 }),
    });
    expect(code).toBe(RUN_EXIT.budgetExceeded);
    expect(errors.some((l) => l.includes("wall-clock budget exceeded"))).toBe(true);
  });

  it("kills a hanging Pi process when wall-clock is exceeded", async () => {
    const stubDir = mkdtempSync(join(tmpdir(), "pi-stub-"));
    const stub = join(stubDir, "pi");
    writeFileSync(
      stub,
      "#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n",
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH ?? "";
    process.env.PATH = `${stubDir}:${originalPath}`;
    try {
      const started = Date.now();
      const code = await runContained(["--prompt", "hang", "--max-wall-clock", "200"], {
        cwd: root,
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
        generateRunId: () => "hangrun",
      });
      expect(code).toBe(RUN_EXIT.budgetExceeded);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      process.env.PATH = originalPath;
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  it("prunes leftover worktrees and keeps agent refs", async () => {
    const created = createContainedWorktree(root, "leftover", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "x.txt"), "x\n");

    const code = await runContained(["prune"], io());
    expect(code).toBe(RUN_EXIT.success);
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(git(root, "branch", "--list", "agent/leftover")).toContain("agent/leftover");
  });

  it("reads the prompt from --prompt-file", async () => {
    const promptPath = join(root, "prompt.txt");
    writeFileSync(promptPath, "from file\n");
    let seen = "";
    const code = await runContained(["--prompt-file", promptPath], {
      ...io(),
      runPi: async (session) => {
        seen = session.prompt;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    expect(seen).toBe("from file\n");
    expect(readFileSync(promptPath, "utf-8")).toBe("from file\n");
  });
});

describe("bin/pi-harness.mjs run dispatch", () => {
  it("dispatches run --help", () => {
    const result = spawnSync(process.execPath, [BIN, "run", "--help"], { encoding: "utf-8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("pi-harness run");
  });
});
