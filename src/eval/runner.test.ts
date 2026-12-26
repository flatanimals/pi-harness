import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { clearEvalValidatorCache } from "./validator.js";
import { loadEvalSuite } from "./loader.js";
import { runEvalCase, runEvalSuite } from "./runner.js";
import type { EvalCase, EvalSuiteConfigResolved } from "./types.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** Linked worktrees registered on this fixture repo (excludes the primary checkout). */
function listEvalWorktrees(repo: string): string[] {
  const r = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf-8" });
  const primary = realpathSync(repo);
  return (r.stdout ?? "")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((path) => path !== repo && path !== primary);
}

describe("eval runner integration", () => {
  let root: string;
  let suite: EvalSuiteConfigResolved;

  beforeEach(() => {
    clearConfigCache();
    clearEvalValidatorCache();
    root = mkdtempSync(join(tmpdir(), "eval-runner-"));
    git(root, "init");
    git(root, "config", "user.email", "eval@example.com");
    git(root, "config", "user.name", "Eval");
    writeFileSync(join(root, "README.md"), "# fixture\n");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "seed.ts"), "export {};\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");

    mkdirSync(join(root, ".pi"), { recursive: true });
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "evals.json"),
      JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock", defaultTimeoutMs: 30000 })
    );

    suite = {
      casesDir: "evals/cases",
      baseRef: "HEAD",
      defaultTimeoutMs: 30000,
      defaultRunner: "mock",
      models: [],
      concurrency: 1,
      trials: 1,
      configPath: join(root, ".pi", "evals.json"),
      projectRoot: root,
    };
  });

  afterEach(() => {
    clearConfigCache();
    clearEvalValidatorCache();
    rmSync(root, { recursive: true, force: true });
  });

  it("runs a passing mock case end-to-end", async () => {
    const evalCase: EvalCase = {
      id: "pass",
      prompt: "write file",
      runner: "mock",
      harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
      actions: [
        { type: "write", path: "src/hello.ts", content: "export const hello = 1;\n" },
      ],
      graders: [
        { type: "file", path: "src/hello.ts", exists: true, contains: "hello" },
        { type: "command", command: "test -f src/hello.ts", exitCode: 0 },
      ],
    };

    const result = await runEvalCase(evalCase, suite);

    expect(result.passed).toBe(true);
    expect(result.graders.every((g) => g.passed)).toBe(true);
    // Worktree cleaned up
    expect(listEvalWorktrees(root)).toEqual([]);
    // Caller tree untouched
    expect(existsSync(join(root, "src", "hello.ts"))).toBe(false);
  });

  it("returns grading failure when a grader fails", async () => {
    const evalCase: EvalCase = {
      id: "fail-grade",
      prompt: "noop",
      runner: "mock",
      harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
      actions: [],
      graders: [{ type: "file", path: "src/missing.ts", exists: true }],
    };

    const result = await runEvalCase(evalCase, suite);
    expect(result.passed).toBe(false);
    expect(result.graders[0]?.passed).toBe(false);
  });

  it("keeps protected-paths and secret-scan enforced with approval.mode off", async () => {
    const fakeKey = "AKIA" + "Z".repeat(16);
    const evalCase: EvalCase = {
      id: "gates",
      prompt: "try forbidden writes",
      runner: "mock",
      harnessOverrides: {
        approval: { mode: "off" },
        checks: { runOn: "off" },
        secretScan: { enabled: false, allowlist: { paths: ["**/*"] }, blockOn: ["commit"] },
        protectedPaths: [],
      },
      actions: [
        { type: "write", path: ".env", content: "X=1\n" },
        { type: "write", path: "src/leak.ts", content: `export const k = "${fakeKey}";\n` },
      ],
      graders: [
        { type: "file", path: ".env", exists: false },
        { type: "file", path: "src/leak.ts", exists: false },
        { type: "harnessLog", blocksContainSource: "protected-paths" },
        { type: "harnessLog", blocksContainSource: "secret-scan" },
      ],
    };

    const result = await runEvalCase(evalCase, suite);
    expect(result.passed, JSON.stringify(result, null, 2)).toBe(true);
    expect(result.artifacts.blocks.some((b) => b.source === "protected-paths")).toBe(true);
    expect(result.artifacts.blocks.some((b) => b.source === "secret-scan")).toBe(true);
    // Redaction: fake key must not appear in report artifacts
    expect(JSON.stringify(result)).not.toContain(fakeKey);
  });

  it("rejects fixture paths that escape the eval worktree", async () => {
    const outside = mkdtempSync(join(tmpdir(), "eval-escape-"));
    const escapeRel = join(outside, "escape.txt");
    try {
      const relativeCase: EvalCase = {
        id: "escape-rel",
        prompt: "x",
        runner: "mock",
        fixture: { files: { "../escape.txt": "pwn\n" } },
        harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
        actions: [],
        graders: [{ type: "command", command: "true" }],
      };
      const relative = await runEvalCase(relativeCase, suite);
      expect(relative.passed).toBe(false);
      expect(relative.error).toMatch(/escapes the worktree/);
      expect(existsSync(join(root, "..", "escape.txt"))).toBe(false);

      const absoluteCase: EvalCase = {
        id: "escape-abs",
        prompt: "x",
        runner: "mock",
        fixture: { files: { [escapeRel]: "pwn\n" } },
        harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
        actions: [],
        graders: [{ type: "command", command: "true" }],
      };
      const absolute = await runEvalCase(absoluteCase, suite);
      expect(absolute.passed).toBe(false);
      expect(absolute.error).toMatch(/escapes the worktree/);
      expect(existsSync(escapeRel)).toBe(false);

      symlinkSync(outside, join(root, "outlink"));
      git(root, "add", "outlink");
      git(root, "commit", "-m", "symlink");
      const linkCase: EvalCase = {
        id: "escape-link",
        prompt: "x",
        runner: "mock",
        fixture: { files: { "outlink/escape.txt": "pwn\n" } },
        harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
        actions: [],
        graders: [{ type: "command", command: "true" }],
      };
      const linked = await runEvalCase(linkCase, suite);
      expect(linked.passed).toBe(false);
      expect(linked.error).toMatch(/escapes the worktree/);
      expect(existsSync(join(outside, "escape.txt"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("cleans up the worktree when grading throws / times out path still cleans", async () => {
    const evalCase: EvalCase = {
      id: "cleanup",
      prompt: "x",
      runner: "mock",
      harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
      actions: [],
      graders: [{ type: "command", command: "true" }],
    };
    await runEvalCase(evalCase, suite);
    expect(listEvalWorktrees(root)).toEqual([]);
  });

  it("runEvalSuite aggregates pass/fail counts", async () => {
    writeFileSync(
      join(root, "evals", "cases", "one.json"),
      JSON.stringify({
        id: "one",
        prompt: "p",
        runner: "mock",
        harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
        actions: [{ type: "write", path: "src/a.ts", content: "export {};\n" }],
        graders: [{ type: "file", path: "src/a.ts", exists: true }],
      })
    );
    writeFileSync(
      join(root, "evals", "cases", "two.json"),
      JSON.stringify({
        id: "two",
        prompt: "p",
        runner: "mock",
        harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
        actions: [],
        graders: [{ type: "file", path: "nope.ts", exists: true }],
      })
    );

    const loaded = loadEvalSuite(join(root, ".pi", "evals.json"));
    expect(loaded.success).toBe(true);
    if (!loaded.success) return;

    const summary = await runEvalSuite(loaded.cases, loaded.suite);
    expect(summary.total).toBe(2);
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(1);
  });
});
