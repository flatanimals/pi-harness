import { describe, it, expect } from "vitest";
import { validateConfig } from "./validator.js";

describe("validateConfig", () => {
  it("accepts a minimal valid config", () => {
    const result = validateConfig({});
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("accepts a full valid config", () => {
    const result = validateConfig({
      components: [
        {
          name: "api",
          paths: ["api/**"],
          test: { command: "npm test", timeout: 60000 },
          lint: { command: "npm run lint" },
          typecheck: { command: "npm run typecheck" },
        },
        {
          name: "ui",
          paths: ["ui/**", "components/**"],
          test: { command: "npm test" },
        },
      ],
      protectedPaths: [".env", "config/secrets/**"],
      planDir: "docs/plans",
      approval: {
        mode: "required",
        exemptPaths: ["docs/**"],
      },
      checks: {
        maxRetries: 3,
        defaultTimeout: 300000,
        runOn: "settle",
      },
      runLog: {
        enabled: true,
        dir: ".pi/runs",
      },
      secretScan: {
        enabled: true,
        scanner: "auto",
        allowlist: { paths: ["credentials.yml.enc"] },
        blockOn: ["commit", "push", "write"],
      },
      usage: {
        enabled: true,
        jsonl: true,
        summary: true,
        otel: { enabled: false },
        extraToolLabels: ["my_tool"],
      },
      refGuard: { enabled: true },
      containment: {
        protectedRefs: ["main", "master", "release/*"],
        allowedCommands: ["npm run build"],
        blockMerge: true,
        blockPublish: true,
      },
      budget: { maxCostUsd: 5, maxTurns: 50, maxWallClockMs: 1800000, maxToolRetries: 2 },
      handoff: { requireChecks: true, requireEval: false, pushBranch: false },
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it.each([".", "./", "../outside", "*", "/tmp/plans", "", "..", "docs/**"])(
    "rejects unsafe planDir %j",
    (planDir) => {
      const result = validateConfig({ planDir });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.path === "planDir")).toBe(true);
    }
  );

  it("accepts a relative planDir subdirectory", () => {
    expect(validateConfig({ planDir: "docs/plans" }).valid).toBe(true);
  });

  it("rejects non-object config", () => {
    expect(validateConfig(null).valid).toBe(false);
    expect(validateConfig([]).valid).toBe(false);
    expect(validateConfig("string").valid).toBe(false);
  });

  it("rejects unknown top-level properties", () => {
    const result = validateConfig({ unknownProp: true });
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain("unknown property");
  });

  describe("components validation", () => {
    it("requires components to be an array", () => {
      const result = validateConfig({ components: "not-array" });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toBe("components");
    });

    it("requires name to be a non-empty string", () => {
      const result = validateConfig({
        components: [{ name: "", paths: ["src/**"] }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/components.*name/);
    });

    it("requires paths to be a non-empty array", () => {
      const result = validateConfig({
        components: [{ name: "test", paths: [] }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/components.*paths/);
    });

    it("rejects duplicate component names", () => {
      const result = validateConfig({
        components: [
          { name: "api", paths: ["api/**"] },
          { name: "api", paths: ["other/**"] },
        ],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toContain("duplicate");
    });

    it("validates check command structure", () => {
      const result = validateConfig({
        components: [
          {
            name: "test",
            paths: ["src/**"],
            test: { command: "" },
          },
        ],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/test.*command/);
    });

    it("validates timeout is >= 1000", () => {
      const result = validateConfig({
        components: [
          {
            name: "test",
            paths: ["src/**"],
            test: { command: "npm test", timeout: 500 },
          },
        ],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/test.*timeout/);
    });

    it("accepts optional components[].eval", () => {
      const result = validateConfig({
        components: [
          {
            name: "api",
            paths: ["api/**"],
            eval: { command: "npm run eval", timeout: 60000 },
          },
        ],
      });
      expect(result.valid).toBe(true);
    });

    it("rejects unknown keys on a component (including typos of eval)", () => {
      const result = validateConfig({
        components: [{ name: "api", paths: ["api/**"], evall: { command: "npm run eval" } }],
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toContain("unknown property");
    });
  });

  describe("approval validation", () => {
    it("requires mode when approval is specified", () => {
      const result = validateConfig({ approval: {} });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.message.includes("mode"))).toBe(true);
    });

    it("only accepts 'required', 'contained', or 'off' for mode", () => {
      expect(validateConfig({ approval: { mode: "contained" } }).valid).toBe(true);
      const result = validateConfig({ approval: { mode: "invalid" } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/approval.*mode/);
    });

    it("validates exemptPaths is an array of strings", () => {
      const result = validateConfig({
        approval: { mode: "required", exemptPaths: [123] },
      });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/exemptPaths/);
    });
  });

  describe("checks validation", () => {
    it("validates maxRetries is 0-5", () => {
      const result = validateConfig({ checks: { maxRetries: 10 } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/maxRetries/);
    });

    it("validates defaultTimeout is >= 1000", () => {
      const result = validateConfig({ checks: { defaultTimeout: 100 } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/defaultTimeout/);
    });

    it("accepts checks.strict as a boolean", () => {
      expect(validateConfig({ checks: { strict: true } }).valid).toBe(true);
      expect(validateConfig({ checks: { strict: false } }).valid).toBe(true);
    });

    it("rejects a non-boolean checks.strict", () => {
      for (const value of ["true", 1, null]) {
        const result = validateConfig({ checks: { strict: value } });
        expect(result.valid).toBe(false);
        expect(result.errors[0]?.path).toMatch(/strict/);
      }
    });

    it("rejects unknown keys under checks", () => {
      expect(validateConfig({ checks: { strikt: true } }).valid).toBe(false);
    });

    it("only accepts 'settle' or 'off' for runOn", () => {
      const result = validateConfig({ checks: { runOn: "always" } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/runOn/);
    });
  });

  describe("budget validation", () => {
    it("accepts maxToolRetries", () => {
      expect(validateConfig({ budget: { maxToolRetries: 0 } }).valid).toBe(true);
    });

    it("rejects unknown keys under budget", () => {
      expect(validateConfig({ budget: { maxRetries: 2 } }).valid).toBe(false);
    });
  });

  describe("handoff validation", () => {
    it("accepts requireEval with evalTags or evalCaseIds", () => {
      expect(validateConfig({ handoff: { requireEval: true, evalTags: ["smoke"] } }).valid).toBe(true);
      expect(validateConfig({ handoff: { requireEval: true, evalCaseIds: ["case-a"] } }).valid).toBe(true);
      expect(
        validateConfig({ handoff: { requireEval: true, evalTags: ["smoke"], evalCaseIds: ["case-a"] } }).valid
      ).toBe(true);
    });

    it("rejects requireEval without evalTags or evalCaseIds", () => {
      const result = validateConfig({ handoff: { requireEval: true } });
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.message.includes("evalTags") && e.message.includes("evalCaseIds"))).toBe(
        true
      );
    });

    it("accepts handoff.referenceTests with commands", () => {
      expect(
        validateConfig({
          handoff: {
            referenceTests: {
              files: { "test/reference.js": "ref-suite/reference.js" },
              commands: [{ command: "node test/reference.js", timeout: 5000 }],
            },
          },
        }).valid
      ).toBe(true);
    });

    it("rejects referenceTests without commands", () => {
      const result = validateConfig({ handoff: { referenceTests: { dir: "suite" } } });
      expect(result.valid).toBe(false);
    });

    it("rejects reference overlay path traversal and .git targets", () => {
      expect(
        validateConfig({
          handoff: {
            referenceTests: {
              files: { "../escape.js": "suite/escape.js" },
              commands: [{ command: "true" }],
            },
          },
        }).valid
      ).toBe(false);
      expect(
        validateConfig({
          handoff: {
            referenceTests: {
              files: { ".git/config": "suite/config" },
              commands: [{ command: "true" }],
            },
          },
        }).valid
      ).toBe(false);
    });

    it("rejects NUL overlay destinations and prototype keys", () => {
      expect(
        validateConfig({
          handoff: {
            referenceTests: {
              files: { "ref\0.js": "suite/ref.js" },
              commands: [{ command: "true" }],
            },
          },
        }).valid
      ).toBe(false);
      expect(
        validateConfig(
          JSON.parse(
            '{"handoff":{"referenceTests":{"files":{"__proto__":"suite/ref.js"},"commands":[{"command":"true"}]}}}'
          )
        ).valid
      ).toBe(false);
      expect(
        validateConfig({
          handoff: {
            referenceTests: {
              files: { constructor: "suite/ref.js" },
              commands: [{ command: "true" }],
            },
          },
        }).valid
      ).toBe(false);
    });

    it("rejects requireEval with empty evalTags and evalCaseIds", () => {
      const result = validateConfig({ handoff: { requireEval: true, evalTags: [], evalCaseIds: [] } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toContain("handoff.requireEval is true");
    });
  });

  describe("runLog validation", () => {
    it("validates enabled is a boolean", () => {
      const result = validateConfig({ runLog: { enabled: "yes" } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/enabled/);
    });

    it("validates dir is a string", () => {
      const result = validateConfig({ runLog: { dir: 123 } });
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.path).toMatch(/dir/);
    });
  });

  describe("containment.env.allow", () => {
    it.each(["__proto__", "constructor", "prototype"])("rejects prototype env name %s", (name) => {
      const result = validateConfig({ containment: { env: { allow: [name] } } });
      expect(result.valid).toBe(false);
    });

    it("accepts a normal allowlist name", () => {
      expect(validateConfig({ containment: { env: { allow: ["DATABASE_URL"] } } }).valid).toBe(true);
    });
  });
});
