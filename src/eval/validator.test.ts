import { describe, it, expect, afterEach } from "vitest";
import { clearEvalValidatorCache, validateEvalCase, validateSuiteConfig } from "./validator.js";

afterEach(() => clearEvalValidatorCache());

describe("validateSuiteConfig", () => {
  it("accepts an empty suite object", () => {
    expect(validateSuiteConfig({}).valid).toBe(true);
  });

  it("accepts a full suite config", () => {
    const result = validateSuiteConfig({
      casesDir: "evals/cases",
      baseRef: "HEAD",
      defaultTimeoutMs: 60000,
      defaultRunner: "mock",
    });
    expect(result.valid).toBe(true);
  });

  it("rejects unknown properties", () => {
    const result = validateSuiteConfig({ unexpected: true });
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain("unknown property");
  });

  it("rejects invalid defaultRunner", () => {
    const result = validateSuiteConfig({ defaultRunner: "live" });
    expect(result.valid).toBe(false);
  });
});

describe("validateEvalCase", () => {
  const base = {
    id: "case-1",
    prompt: "do a thing",
    graders: [{ type: "file" as const, path: "src/a.ts", exists: true }],
  };

  it("accepts a minimal valid case", () => {
    expect(validateEvalCase(base).valid).toBe(true);
  });

  it("accepts mock actions and harnessOverrides", () => {
    const result = validateEvalCase({
      ...base,
      description: "desc",
      tags: ["mock"],
      runner: "mock",
      timeoutMs: 5000,
      harnessOverrides: { approval: { mode: "off" } },
      fixture: { files: { "src/a.ts": "x" } },
      actions: [{ type: "write", path: "src/a.ts", content: "x" }],
      graders: [
        { type: "command", command: "true", exitCode: 0 },
        { type: "gitDiff", contains: "a.ts" },
        { type: "harnessLog", blocksContainSource: "secret-scan" },
      ],
    });
    expect(result.valid).toBe(true);
  });

  it("rejects missing id", () => {
    const { id: _id, ...rest } = base;
    expect(validateEvalCase(rest).valid).toBe(false);
  });

  it("rejects empty graders", () => {
    expect(validateEvalCase({ ...base, graders: [] }).valid).toBe(false);
  });

  it("rejects unknown grader properties", () => {
    const result = validateEvalCase({
      ...base,
      graders: [{ type: "file", path: "a.ts", weird: true }],
    });
    expect(result.valid).toBe(false);
  });

  it("rejects unknown top-level case properties", () => {
    const result = validateEvalCase({ ...base, extra: 1 });
    expect(result.valid).toBe(false);
  });
});
