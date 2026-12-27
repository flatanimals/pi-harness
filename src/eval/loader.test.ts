import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  loadEvalSuite,
  parseCaseIdArgs,
  parseModelArgs,
  resolveBenchmarkOptions,
  selectCases,
  defaultEvalConfigPath,
} from "./loader.js";
import { clearEvalValidatorCache } from "./validator.js";
import type { EvalSuiteConfigResolved } from "./types.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("eval loader", () => {
  let root: string;

  beforeEach(() => {
    clearEvalValidatorCache();
    root = mkdtempSync(join(tmpdir(), "eval-loader-"));
    git(root, "init");
    git(root, "config", "user.email", "eval@example.com");
    git(root, "config", "user.name", "Eval");
    writeFileSync(join(root, "README.md"), "# fixture\n");
    git(root, "add", "README.md");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    clearEvalValidatorCache();
    rmSync(root, { recursive: true, force: true });
  });

  it("defaultEvalConfigPath points at .pi/evals.json", () => {
    expect(defaultEvalConfigPath(root)).toBe(join(root, ".pi", "evals.json"));
  });

  it("loads suite + JSON/JSONL cases and resolves git project root", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "evals.json"),
      JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock" })
    );
    writeFileSync(
      join(root, "evals", "cases", "a.json"),
      JSON.stringify({
        id: "a",
        prompt: "p",
        graders: [{ type: "file", path: "README.md", exists: true }],
      })
    );
    writeFileSync(
      join(root, "evals", "cases", "b.jsonl"),
      JSON.stringify({
        id: "b",
        prompt: "p2",
        graders: [{ type: "command", command: "true" }],
      }) + "\n"
    );

    const loaded = loadEvalSuite(join(root, ".pi", "evals.json"));
    expect(loaded.success).toBe(true);
    if (!loaded.success) return;
    expect(loaded.suite.projectRoot).toBe(root);
    expect(loaded.cases.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });

  it("rejects duplicate case ids", () => {
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    const config = join(root, "evals.json");
    writeFileSync(config, JSON.stringify({ casesDir: "evals/cases" }));
    const body = JSON.stringify({
      id: "dup",
      prompt: "p",
      graders: [{ type: "file", path: "x", exists: true }],
    });
    writeFileSync(join(root, "evals", "cases", "1.json"), body);
    writeFileSync(join(root, "evals", "cases", "2.json"), body);

    const loaded = loadEvalSuite(config);
    expect(loaded.success).toBe(false);
    if (loaded.success) return;
    expect(loaded.error).toContain("Duplicate");
  });

  it("rejects casesDir outside the project root", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "evals.json"), JSON.stringify({ casesDir: "../outside-cases" }));
    const loaded = loadEvalSuite(join(root, ".pi", "evals.json"));
    expect(loaded.success).toBe(false);
    if (loaded.success) return;
    expect(loaded.error).toContain("casesDir must stay inside the project root");
  });

  it("rejects a symlinked casesDir that points outside the repo", () => {
    const outside = mkdtempSync(join(tmpdir(), "eval-outside-"));
    try {
      writeFileSync(
        join(outside, "escaped.json"),
        JSON.stringify({
          id: "escaped",
          prompt: "p",
          graders: [{ type: "file", path: "README.md", exists: true }],
        })
      );
      mkdirSync(join(root, ".pi"), { recursive: true });
      mkdirSync(join(root, "evals"), { recursive: true });
      symlinkSync(outside, join(root, "evals", "cases"));
      writeFileSync(join(root, ".pi", "evals.json"), JSON.stringify({ casesDir: "evals/cases" }));
      const loaded = loadEvalSuite(join(root, ".pi", "evals.json"));
      expect(loaded.success).toBe(false);
      if (loaded.success) return;
      expect(loaded.error).toContain("casesDir must stay inside the project root");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects invalid suite schema", () => {
    const config = join(root, "bad.json");
    writeFileSync(config, JSON.stringify({ defaultRunner: "nope" }));
    const loaded = loadEvalSuite(config);
    expect(loaded.success).toBe(false);
  });

  it("selectCases errors on unknown ids", () => {
    const cases = [
      {
        id: "a",
        prompt: "p",
        graders: [{ type: "file" as const, path: "x", exists: true }],
      },
    ];
    expect(selectCases(cases, ["a"]).ok).toBe(true);
    const miss = selectCases(cases, ["missing"]);
    expect(miss.ok).toBe(false);
    if (miss.ok) return;
    expect(miss.error).toContain("Unknown");
  });

  it("parseCaseIdArgs supports commas and repeats", () => {
    expect(parseCaseIdArgs(["a,b", "c", "d,e"])).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("parseModelArgs supports commas and repeats", () => {
    expect(parseModelArgs(["a,b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("resolveBenchmarkOptions prefers CLI over suite and validates bounds", () => {
    const suite: EvalSuiteConfigResolved = {
      casesDir: "evals/cases",
      baseRef: "HEAD",
      defaultTimeoutMs: 1000,
      defaultRunner: "mock",
      models: ["suite-a"],
      concurrency: 2,
      trials: 3,
      configPath: "/x",
      projectRoot: root,
    };
    expect(resolveBenchmarkOptions({ suite })).toEqual({
      models: ["suite-a"],
      concurrency: 2,
      trials: 3,
    });
    expect(
      resolveBenchmarkOptions({
        suite,
        models: ["cli-a", "cli-b"],
        concurrency: 4,
        trials: 1,
      })
    ).toEqual({ models: ["cli-a", "cli-b"], concurrency: 4, trials: 1 });
    expect(() => resolveBenchmarkOptions({ suite, concurrency: 0 })).toThrow(
      /positive integer/
    );
    expect(() => resolveBenchmarkOptions({ suite, trials: 0 })).toThrow(
      /positive integer/
    );
  });
});
