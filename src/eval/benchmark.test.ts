import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { clearEvalValidatorCache } from "./validator.js";
import { loadEvalSuite } from "./loader.js";
import { formatHumanSummary, runEvalSuite } from "./runner.js";
import { syntheticUsageForModel } from "./mock-session.js";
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

describe("multi-model / parallel benchmark integration", () => {
  let root: string;
  let suite: EvalSuiteConfigResolved;

  beforeEach(() => {
    clearConfigCache();
    clearEvalValidatorCache();
    root = mkdtempSync(join(tmpdir(), "eval-bench-"));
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
      JSON.stringify({
        casesDir: "evals/cases",
        defaultRunner: "mock",
        defaultTimeoutMs: 30000,
        models: ["model-a", "model-b"],
        concurrency: 2,
        trials: 1,
      })
    );

    suite = {
      casesDir: "evals/cases",
      baseRef: "HEAD",
      defaultTimeoutMs: 30000,
      defaultRunner: "mock",
      models: ["model-a", "model-b"],
      concurrency: 2,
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

  const passCase: EvalCase = {
    id: "pass-write",
    prompt: "write file",
    runner: "mock",
    harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
    actions: [{ type: "write", path: "src/hello.ts", content: "export const hello = 1;\n" }],
    graders: [
      { type: "file", path: "src/hello.ts", exists: true, contains: "hello" },
    ],
  };

  const failCase: EvalCase = {
    id: "fail-missing",
    prompt: "noop",
    runner: "mock",
    harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
    actions: [],
    graders: [{ type: "file", path: "src/missing.ts", exists: true }],
  };

  it("runs models in parallel isolated worktrees and cleans all up", async () => {
    const summary = await runEvalSuite([passCase, failCase], suite, {
      models: ["model-a", "model-b"],
      concurrency: 3,
      trials: 1,
    });

    // 2 cases × 2 models
    expect(summary.total).toBe(4);
    expect(summary.passed).toBe(2);
    expect(summary.failed).toBe(2);
    expect(summary.comparison).toBeDefined();
    expect(summary.comparison).toHaveLength(2);

    for (const c of summary.cases) {
      expect(c.model).toBeTruthy();
      expect(c.artifacts.usage).toBeDefined();
    }

    expect(listEvalWorktrees(root)).toEqual([]);
    expect(existsSync(join(root, "src", "hello.ts"))).toBe(false);
  });

  it("aggregates multi-trial metrics and emits distinct model token costs", async () => {
    const summary = await runEvalSuite([passCase], suite, {
      models: ["alpha", "beta"],
      concurrency: 2,
      trials: 2,
    });

    expect(summary.total).toBe(4);
    expect(summary.trials).toBe(2);
    expect(summary.cases.every((c) => c.trial === 1 || c.trial === 2)).toBe(true);

    const usageA = syntheticUsageForModel("alpha");
    const usageB = syntheticUsageForModel("beta");
    expect(usageA.total).not.toBe(usageB.total);

    const aggA = summary.comparison?.find((c) => c.model === "alpha");
    const aggB = summary.comparison?.find((c) => c.model === "beta");
    expect(aggA?.total).toBe(2);
    expect(aggB?.total).toBe(2);
    expect(aggA?.passRate).toBe(1);
    expect(aggA?.tokens.total).toBe(usageA.total * 2);
    expect(aggB?.tokens.total).toBe(usageB.total * 2);
    expect(aggA?.costUsd).toBeCloseTo(usageA.cost * 2);
    expect(aggB?.costUsd).toBeCloseTo(usageB.cost * 2);

    const human = formatHumanSummary(summary);
    expect(human).toContain("Comparison (by model):");
    expect(human).toContain("alpha");
    expect(human).toContain("beta");
  });

  it("cleans worktrees when a concurrent run fails grading", async () => {
    const summary = await runEvalSuite([failCase], suite, {
      models: ["m1", "m2", "m3"],
      concurrency: 3,
      trials: 2,
    });
    expect(summary.failed).toBe(6);
    expect(listEvalWorktrees(root)).toEqual([]);
  });

  it("loads suite models/concurrency/trials defaults from evals.json", () => {
    writeFileSync(
      join(root, "evals", "cases", "one.json"),
      JSON.stringify(passCase)
    );
    const loaded = loadEvalSuite(join(root, ".pi", "evals.json"));
    expect(loaded.success).toBe(true);
    if (!loaded.success) return;
    expect(loaded.suite.models).toEqual(["model-a", "model-b"]);
    expect(loaded.suite.concurrency).toBe(2);
    expect(loaded.suite.trials).toBe(1);
  });

  it("keeps single-model single-trial JSON backward compatible (no comparison)", async () => {
    const summary = await runEvalSuite([passCase], {
      ...suite,
      models: [],
      concurrency: 1,
      trials: 1,
    });
    expect(summary.total).toBe(1);
    expect(summary.comparison).toBeUndefined();
    expect(summary.cases[0]?.model).toBeUndefined();
    const json = JSON.parse(JSON.stringify(summary)) as Record<string, unknown>;
    expect(json).toHaveProperty("passed");
    expect(json).toHaveProperty("failed");
    expect(json).toHaveProperty("total");
    expect(json).toHaveProperty("cases");
    expect(json).not.toHaveProperty("comparison");
  });
});
