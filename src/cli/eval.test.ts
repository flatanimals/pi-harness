import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    const opts = parseEvalArgs([
      "--list",
      "--json",
      "--config",
      "/tmp/evals.json",
      "--case",
      "a,b",
      "--case",
      "c",
    ]);
    expect(opts.list).toBe(true);
    expect(opts.json).toBe(true);
    expect(opts.config).toBe(resolve("/tmp/evals.json"));
    expect(opts.caseIds).toEqual(["a", "b", "c"]);
  });

  it("throws on unknown args", () => {
    expect(() => parseEvalArgs(["--nope"])).toThrow(/Unknown/);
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
  });
});
