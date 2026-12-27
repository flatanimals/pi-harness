import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync, mkdtempSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadConfig,
  loadConfigFromPath,
  findConfigPath,
  clearConfigCache,
  getConfig,
  getConfigPath,
} from "./loader.js";

describe("config loader", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `pi-harness-test-${Date.now()}`);
    mkdirSync(testDir, { recursive: true });
    clearConfigCache();
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  describe("findConfigPath", () => {
    it("finds .pi/harness.json", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), "{}");
      expect(findConfigPath(testDir)).toBe(join(testDir, ".pi", "harness.json"));
    });

    it("finds harness.json in root", () => {
      writeFileSync(join(testDir, "harness.json"), "{}");
      expect(findConfigPath(testDir)).toBe(join(testDir, "harness.json"));
    });

    it("prefers .pi/harness.json over root", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), '{"planDir": "in-pi"}');
      writeFileSync(join(testDir, "harness.json"), '{"planDir": "in-root"}');
      expect(findConfigPath(testDir)).toBe(join(testDir, ".pi", "harness.json"));
    });

    it("returns null when no config exists", () => {
      expect(findConfigPath(testDir)).toBeNull();
    });
  });

  describe("loadConfig", () => {
    it("returns error when no config found", () => {
      const result = loadConfig(testDir);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("No harness.json found");
      }
    });

    it("returns error for invalid JSON", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), "not json");
      const result = loadConfig(testDir);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain("Invalid JSON");
      }
    });

    it("returns error with details for invalid config", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({ components: "not-array" })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.details).toBeDefined();
        expect(result.details?.length).toBeGreaterThan(0);
      }
    });

    it("loads valid config with defaults applied", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          planDir: "plans",
          components: [{ name: "app", paths: ["src/**"] }],
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.planDir).toBe("plans");
        expect(result.config.components).toHaveLength(1);
        expect(result.config.approval.mode).toBe("required");
        expect(result.config.checks.maxRetries).toBe(2);
        expect(result.config.runLog.enabled).toBe(true);
        expect(result.config.refGuard.enabled).toBe(true);
        expect(result.config.containment.protectedRefs).toEqual(["main", "master", "release/*"]);
        expect(result.config.containment.allowedCommands).toEqual([]);
        expect(result.config.containment.env).toEqual({ mode: "allowlist", allow: [] });
        expect(result.config.handoff.pushBranch).toBe(false);
        expect(result.config.handoff.requireChecks).toBe(true);
        expect(result.config.handoff.requireEval).toBe(false);
        expect(result.config.handoff.evalCaseIds).toEqual([]);
        expect(result.config.handoff.evalTags).toEqual([]);
        expect(result.config.handoff.referenceTests).toBeUndefined();
        expect(result.config.budget).toEqual({});
      }
    });

    it("loads containment.env allowlist settings", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          containment: { env: { mode: "allowlist", allow: ["DATABASE_URL"] } },
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.containment.env).toEqual({
          mode: "allowlist",
          allow: ["DATABASE_URL"],
        });
      }
    });

    it("loads contained approval mode and allowedCommands", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          approval: { mode: "contained" },
          containment: { allowedCommands: ["npm run build"] },
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.approval.mode).toBe("contained");
        expect(result.config.containment.allowedCommands).toEqual(["npm run build"]);
      }
    });

    it("loads budget caps including maxToolRetries", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          budget: { maxCostUsd: 1.5, maxTurns: 4, maxWallClockMs: 2000, maxToolRetries: 1 },
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.budget).toEqual({
          maxCostUsd: 1.5,
          maxTurns: 4,
          maxWallClockMs: 2000,
          maxToolRetries: 1,
        });
      }
    });
  });

  describe("loadConfigFromPath", () => {
    it("loads from explicit path", () => {
      const configPath = join(testDir, "custom-config.json");
      writeFileSync(configPath, JSON.stringify({ planDir: "my-plans" }));
      const result = loadConfigFromPath(configPath);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.planDir).toBe("my-plans");
        expect(result.configPath).toBe(configPath);
      }
    });
  });

  describe("defaults", () => {
    it("applies default protectedPaths", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), "{}");
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.protectedPaths).toContain(".env");
        expect(result.config.protectedPaths).toContain(".git/");
        expect(result.config.protectedPaths).toContain("node_modules/");
        expect(result.config.protectedPaths).toContain(".pi/harness.json");
        expect(result.config.protectedPaths).toContain("harness.json");
      }
    });

    it("merges user protectedPaths with defaults", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({ protectedPaths: ["secrets.txt"] })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.protectedPaths).toContain(".env");
        expect(result.config.protectedPaths).toContain(".pi/harness.json");
        expect(result.config.protectedPaths).toContain("harness.json");
        expect(result.config.protectedPaths).toContain("secrets.txt");
      }
    });

    it("keeps default protectedPaths even when the project lists its own or an empty list", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({ protectedPaths: [] })
      );
      const emptied = loadConfig(testDir);
      expect(emptied.success).toBe(true);
      if (emptied.success) {
        expect(emptied.config.protectedPaths).toEqual(
          expect.arrayContaining([".env", ".git/", "node_modules/", ".pi/harness.json", "harness.json"])
        );
      }

      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({ protectedPaths: ["secrets.txt"] })
      );
      const custom = loadConfig(testDir);
      expect(custom.success).toBe(true);
      if (custom.success) {
        expect(custom.config.protectedPaths).toEqual(
          expect.arrayContaining([".env", ".git/", "node_modules/", ".pi/harness.json", "harness.json", "secrets.txt"])
        );
      }
    });

    it("protects a non-default runLog.dir", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), JSON.stringify({ runLog: { dir: "var/runs" } }));
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.protectedPaths).toEqual(expect.arrayContaining(["var/runs", "var/runs/"]));
      }
    });

    it("auto-exempts planDir from approval", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          planDir: "docs/plans",
          approval: { mode: "required" },
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.approval.exemptPaths).toContain("docs/plans/**");
      }
    });

    it("auto-exempts the default planDir when planDir is not set", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), JSON.stringify({ approval: { mode: "required" } }));
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.planDir).toBe("docs/plans");
        expect(result.config.approval.exemptPaths).toContain("docs/plans/**");
      }
    });

    it("auto-exempts planDir in the no-config defaults", () => {
      expect(getConfig(testDir).approval.exemptPaths).toContain("docs/plans/**");
    });

    it("rejects planDir values that would exempt the repository root", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), JSON.stringify({ planDir: "." }));
      const result = loadConfig(testDir);
      expect(result.success).toBe(false);
    });

    it("normalizes a trailing slash on planDir", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(join(testDir, ".pi", "harness.json"), JSON.stringify({ planDir: "plans/" }));
      const result = loadConfig(testDir);
      expect(result.success && result.config.approval.exemptPaths).toEqual(["plans/**"]);
    });

    it("does not duplicate planDir exemption if already present", () => {
      mkdirSync(join(testDir, ".pi"));
      writeFileSync(
        join(testDir, ".pi", "harness.json"),
        JSON.stringify({
          planDir: "docs/plans",
          approval: { mode: "required", exemptPaths: ["docs/plans/**"] },
        })
      );
      const result = loadConfig(testDir);
      expect(result.success).toBe(true);
      if (result.success) {
        const planExempts = result.config.approval.exemptPaths.filter(
          (p) => p === "docs/plans/**"
        );
        expect(planExempts).toHaveLength(1);
      }
    });
  });
});

describe("getConfig cache", () => {
  let a: string;
  let b: string;

  const writeConfig = (dir: string, config: object, mtime?: Date) => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    const file = join(dir, ".pi", "harness.json");
    writeFileSync(file, JSON.stringify(config));
    if (mtime) utimesSync(file, mtime, mtime);
  };

  beforeEach(() => {
    a = mkdtempSync(join(tmpdir(), "cfg-a-"));
    b = mkdtempSync(join(tmpdir(), "cfg-b-"));
    clearConfigCache();
  });

  afterEach(() => {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("keeps separate configs per directory", () => {
    writeConfig(a, { planDir: "plans-a" });
    writeConfig(b, { planDir: "plans-b" });

    expect(getConfig(a).planDir).toBe("plans-a");
    expect(getConfig(b).planDir).toBe("plans-b");
    expect(getConfig(a).planDir).toBe("plans-a");
  });

  it("returns the cached object while the file is unchanged", () => {
    writeConfig(a, { planDir: "x" });
    expect(getConfig(a)).toBe(getConfig(a));
  });

  it("reloads when harness.json changes", () => {
    writeConfig(a, { planDir: "before" }, new Date(2020, 0, 1));
    expect(getConfig(a).planDir).toBe("before");

    writeConfig(a, { planDir: "after" }, new Date(2021, 0, 1));
    expect(getConfig(a).planDir).toBe("after");
  });

  it("picks up a config created after defaults were cached", () => {
    expect(getConfig(a).planDir).toBe("docs/plans");
    writeConfig(a, { planDir: "created" });
    expect(getConfig(a).planDir).toBe("created");
  });

  it("falls back to defaults when the config is deleted", () => {
    writeConfig(a, { planDir: "x" });
    expect(getConfig(a).planDir).toBe("x");
    rmSync(join(a, ".pi"), { recursive: true });
    expect(getConfig(a).planDir).toBe("docs/plans");
  });

  it("warns once and uses defaults for an invalid config", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeConfig(a, { approval: { mode: "sometimes" } });

    expect(getConfig(a).approval.mode).toBe("required");
    getConfig(a);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("Invalid harness.json"))).toHaveLength(1);
  });

  it("does not share default objects between directories", () => {
    getConfig(a).protectedPaths.push("mutated");
    expect(getConfig(b).protectedPaths).not.toContain("mutated");
  });

  it("reports the config path in use", () => {
    expect(getConfigPath(a)).toBeNull();
    writeConfig(a, {});
    expect(getConfigPath(a)).toBe(join(a, ".pi", "harness.json"));
  });
});
