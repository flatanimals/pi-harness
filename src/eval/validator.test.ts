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
      defaultRubric: {
        passThreshold: 80,
        criteria: [{ graderType: "file", weight: 2 }],
      },
      models: ["mock-a", "mock-b"],
      concurrency: 2,
      trials: 3,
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

  it("rejects concurrency / trials below 1", () => {
    expect(validateSuiteConfig({ concurrency: 0 }).valid).toBe(false);
    expect(validateSuiteConfig({ trials: 0 }).valid).toBe(false);
  });

  it("keeps Slice 2–3 suite configs valid without Slice 4 fields", () => {
    expect(
      validateSuiteConfig({
        casesDir: "evals/cases",
        defaultRunner: "mock",
        defaultRubric: { passThreshold: 100 },
      }).valid
    ).toBe(true);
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

  it("accepts contained approval mode and rejects unknown modes", () => {
    expect(
      validateEvalCase({
        ...base,
        harnessOverrides: { approval: { mode: "contained" } },
      }).valid
    ).toBe(true);
    expect(
      validateEvalCase({
        ...base,
        harnessOverrides: { approval: { mode: "auto" } },
      }).valid
    ).toBe(false);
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

  it("accepts an optional weighted rubric on a case", () => {
    const result = validateEvalCase({
      ...base,
      rubric: {
        passThreshold: 70,
        criteria: [
          { graderIndex: 0, weight: 2, id: "primary" },
          { graderType: "command", weight: 1.5 },
        ],
      },
    });
    expect(result.valid).toBe(true);
  });

  it("rejects non-positive rubric weights", () => {
    const result = validateEvalCase({
      ...base,
      rubric: { criteria: [{ graderIndex: 0, weight: 0 }] },
    });
    expect(result.valid).toBe(false);
  });

  it("keeps Slice 2 cases valid without rubric fields", () => {
    expect(
      validateEvalCase({
        id: "mock-pass-write",
        description: "legacy",
        tags: ["mock"],
        prompt: "p",
        runner: "mock",
        actions: [{ type: "write", path: "a.ts", content: "x" }],
        graders: [
          { type: "file", path: "a.ts", exists: true },
          { type: "command", command: "true", exitCode: 0 },
          { type: "gitDiff", contains: "a.ts" },
        ],
      }).valid
    ).toBe(true);
  });
});
