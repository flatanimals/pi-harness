import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadConfig,
  loadConfigFromPath,
  findConfigPath,
  clearConfigCache,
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
        expect(result.config.protectedPaths).toContain("secrets.txt");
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
