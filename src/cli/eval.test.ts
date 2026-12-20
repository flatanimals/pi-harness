import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { clearEvalValidatorCache } from "../eval/validator.js";
import { parseEvalArgs, runEval } from "./eval.js";

const BIN = resolve(__dirname, "../../bin/pi-harness.mjs");

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function writeSuite(root: string): string {
  mkdirSync(join(root, ".pi"), { recursive: true });
  mkdirSync(join(root, "evals", "cases"), { recursive: true });
  const config = join(root, ".pi", "evals.json");
  writeFileSync(
    config,
    JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock", defaultTimeoutMs: 30000 })
  );
  writeFileSync(
    join(root, "evals", "cases", "ok.json"),
    JSON.stringify({
      id: "ok",
      description: "passes",
      prompt: "write",
      runner: "mock",
      harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
      actions: [{ type: "write", path: "src/x.ts", content: "export {};\n" }],
      graders: [{ type: "file", path: "src/x.ts", exists: true }],
    })
  );
  writeFileSync(
    join(root, "evals", "cases", "bad.json"),
    JSON.stringify({
      id: "bad",
      description: "fails grading",
      prompt: "noop",
      runner: "mock",
      harnessOverrides: { approval: { mode: "off" }, checks: { runOn: "off" } },
      actions: [],
      graders: [{ type: "file", path: "missing.ts", exists: true }],
    })
  );
  return config;
}

describe("parseEvalArgs", () => {
  it("parses flags", () => {
    const parsed = parseEvalArgs([
      "--list",
      "--json",
      "--llm-judge",
      "--config",
      "/tmp/evals.json",
      "--case",
      "a,b",
      "--case",
      "c",
      "--models",
      "m1,m2",
      "--model",
      "m3",
      "--concurrency",
      "4",
      "--trials",
      "2",
    ]);
    expect(parsed.mode).toBe("run");
    if (parsed.mode !== "run") return;
    expect(parsed.options.list).toBe(true);
    expect(parsed.options.json).toBe(true);
    expect(parsed.options.llmJudge).toBe(true);
    expect(parsed.options.config).toBe(resolve("/tmp/evals.json"));
    expect(parsed.options.caseIds).toEqual(["a", "b", "c"]);
    expect(parsed.options.models).toEqual(["m1", "m2", "m3"]);
    expect(parsed.options.concurrency).toBe(4);
    expect(parsed.options.trials).toBe(2);
  });

  it("parses capture subcommand", () => {
    const parsed = parseEvalArgs([
      "capture",
      "--run",
      "20261220-010203-abcd",
      "--id",
      "from-run",
      "--force",
      "--json",
    ]);
    expect(parsed.mode).toBe("capture");
    if (parsed.mode !== "capture") return;
    expect(parsed.options.runId).toBe("20261220-010203-abcd");
    expect(parsed.options.caseId).toBe("from-run");
    expect(parsed.options.force).toBe(true);
    expect(parsed.options.json).toBe(true);
  });

  it("throws on unknown args", () => {
    expect(() => parseEvalArgs(["--nope"])).toThrow(/Unknown/);
  });

  it("throws on invalid concurrency / trials", () => {
    expect(() => parseEvalArgs(["--concurrency", "0"])).toThrow(/positive integer/);
    expect(() => parseEvalArgs(["--trials", "0"])).toThrow(/positive integer/);
    expect(() => parseEvalArgs(["--concurrency", "x"])).toThrow(/positive integer/);
  });
});

describe("pi-harness eval CLI", () => {
  let root: string;
  let config: string;

  beforeEach(() => {
    clearConfigCache();
    clearEvalValidatorCache();
    root = mkdtempSync(join(tmpdir(), "eval-cli-"));
    git(root, "init");
    git(root, "config", "user.email", "eval@example.com");
    git(root, "config", "user.name", "Eval");
    writeFileSync(join(root, "README.md"), "# t\n");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "seed.ts"), "export {};\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
    config = writeSuite(root);
  });

  afterEach(() => {
    clearConfigCache();
    clearEvalValidatorCache();
    rmSync(root, { recursive: true, force: true });
  });

  it("--list prints cases without executing", async () => {
    const code = await runEval(["--config", config, "--list"]);
    expect(code).toBe(0);
  });

  it("--list --json emits structured case list", async () => {
    const logs: string[] = [];
    const original = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    try {
      const code = await runEval(["--config", config, "--list", "--json"]);
      expect(code).toBe(0);
      const parsed = JSON.parse(logs.join("\n")) as { cases: Array<{ id: string }> };
      expect(parsed.cases.map((c) => c.id).sort()).toEqual(["bad", "ok"]);
    } finally {
      console.log = original;
    }
  });

  it("exit 0 when selected case passes", async () => {
    const code = await runEval(["--config", config, "--case", "ok", "--json"]);
    expect(code).toBe(0);
  });

  it("exit 1 when a grader fails", async () => {
    const code = await runEval(["--config", config, "--case", "bad"]);
    expect(code).toBe(1);
  });

  it("exit 2 on unknown case id", async () => {
    const code = await runEval(["--config", config, "--case", "nope"]);
    expect(code).toBe(2);
  });

  it("exit 2 on missing config", async () => {
    const code = await runEval(["--config", join(root, "missing.json")]);
    expect(code).toBe(2);
  });

  it("bin wires the eval subcommand", () => {
    const result = spawnSync(process.execPath, [BIN, "eval", "--help"], {
      encoding: "utf-8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("pi-harness eval");
    expect(result.stdout).toContain("capture");
    expect(result.stdout).toContain("--llm-judge");
    expect(result.stdout).toContain("--models");
    expect(result.stdout).toContain("--concurrency");
    expect(result.stdout).toContain("--trials");
  });

  it("exit 2 on --concurrency 0 / --trials 0", async () => {
    expect(await runEval(["--config", config, "--case", "ok", "--concurrency", "0"])).toBe(2);
    expect(await runEval(["--config", config, "--case", "ok", "--trials", "0"])).toBe(2);
  });

  it("multi-model --json includes comparison aggregates", async () => {
    const logs: string[] = [];
    const original = console.log;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    try {
      const code = await runEval([
        "--config",
        config,
        "--case",
        "ok",
        "--models",
        "bench-a,bench-b",
        "--trials",
        "2",
        "--concurrency",
        "2",
        "--json",
      ]);
      expect(code).toBe(0);
      const parsed = JSON.parse(logs.join("\n")) as {
        total: number;
        comparison?: Array<{ model: string; passRate: number; tokens: { total: number } }>;
        models?: string[];
        trials?: number;
      };
      expect(parsed.total).toBe(4);
      expect(parsed.models).toEqual(["bench-a", "bench-b"]);
      expect(parsed.trials).toBe(2);
      expect(parsed.comparison).toHaveLength(2);
      expect(parsed.comparison?.[0]?.passRate).toBe(1);
      expect(parsed.comparison?.[0]?.tokens.total).toBeGreaterThan(0);
    } finally {
      console.log = original;
    }
  });

  it("capture --run writes a case and exits 2 when missing", async () => {
    const runsDir = join(root, ".pi", "runs");
    mkdirSync(runsDir, { recursive: true });
    const runId = "20261220-121212-cap1";
    writeFileSync(
      join(runsDir, `${runId.slice(0, 8)}.jsonl`),
      JSON.stringify({
        runId,
        sessionId: "s",
        event: "end",
        data: {
          changedFiles: ["src/x.ts"],
          blocks: [],
          checkResults: [],
        },
      }) + "\n"
    );

    const code = await runEval([
      "capture",
      "--run",
      runId,
      "--id",
      "captured-cli",
      "--config",
      config,
      "--json",
    ]);
    expect(code).toBe(0);
    expect(existsSync(join(root, "evals", "cases", "captured-cli.json"))).toBe(true);

    const missing = await runEval([
      "capture",
      "--run",
      "nope",
      "--config",
      config,
    ]);
    expect(missing).toBe(2);
  });

  it("advisory --llm-judge does not flip a failing exit code to pass", async () => {
    const { runEvalSuite } = await import("../eval/runner.js");
    const { loadEvalSuite } = await import("../eval/loader.js");
    const loaded = loadEvalSuite(config);
    expect(loaded.success).toBe(true);
    if (!loaded.success) return;
    const bad = loaded.cases.find((c) => c.id === "bad");
    expect(bad).toBeDefined();
    const summary = await runEvalSuite([bad!], loaded.suite, {
      llmJudge: {
        enabled: true,
        transport: async () => ({
          text: JSON.stringify({ score: 100, rationale: "advisory would pass" }),
          model: "mock",
        }),
      },
    });
    expect(summary.failed).toBe(1);
    expect(summary.cases[0]?.passed).toBe(false);
    expect(summary.cases[0]?.llmJudge?.score).toBe(100);
  });
});
