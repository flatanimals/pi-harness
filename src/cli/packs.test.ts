/**
 * Tests that all pack harness.json presets are valid.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../config/validator.js";
import { loadConfig } from "../config/loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "../..");
const PACKS_DIR = join(REPO_ROOT, "packs");

const REQUIRED_PACKS = ["node", "next", "react", "rails"];
/** Overlays have no harness.json: they only contribute AGENTS.md fragments. */
const OVERLAYS = ["frontend", "tailwind"];

describe("pack validation", () => {
  for (const packName of REQUIRED_PACKS) {
    describe(`${packName} pack`, () => {
      const packDir = join(PACKS_DIR, packName);

      it("exists", () => {
        expect(existsSync(packDir)).toBe(true);
      });

      it("has PACK.md", () => {
        expect(existsSync(join(packDir, "PACK.md"))).toBe(true);
      });

      it("has harness.json", () => {
        expect(existsSync(join(packDir, "harness.json"))).toBe(true);
      });

      it("has AGENTS.fragment.md", () => {
        expect(existsSync(join(packDir, "AGENTS.fragment.md"))).toBe(true);
      });

      it("harness.json is valid JSON", () => {
        const content = readFileSync(join(packDir, "harness.json"), "utf-8");
        expect(() => JSON.parse(content)).not.toThrow();
      });

      it("harness.json passes schema validation", () => {
        const content = readFileSync(join(packDir, "harness.json"), "utf-8");
        const config = JSON.parse(content);
        const result = validateConfig(config);

        if (!result.valid) {
          console.error(`${packName} harness.json validation errors:`, result.errors);
        }
        expect(result.valid).toBe(true);
      });

      it("harness.json has required fields", () => {
        const content = readFileSync(join(packDir, "harness.json"), "utf-8");
        const config = JSON.parse(content);

        expect(config.components).toBeDefined();
        expect(config.components.length).toBeGreaterThan(0);
        expect(config.protectedPaths).toBeDefined();
        expect(config.approval).toBeDefined();
        expect(config.approval.mode).toBe("required");
      });

      it("harness.json has valid component structure", () => {
        const content = readFileSync(join(packDir, "harness.json"), "utf-8");
        const config = JSON.parse(content);

        for (const component of config.components) {
          expect(typeof component.name).toBe("string");
          expect(component.name.length).toBeGreaterThan(0);
          expect(Array.isArray(component.paths)).toBe(true);
          expect(component.paths.length).toBeGreaterThan(0);
        }
      });

      it("harness.json protectedPaths are sensible for stack", () => {
        const content = readFileSync(join(packDir, "harness.json"), "utf-8");
        const config = JSON.parse(content);

        expect(config.protectedPaths).toContain(".env");

        if (packName === "rails") {
          expect(config.protectedPaths).toContain("db/schema.rb");
          expect(config.protectedPaths).toContain("config/master.key");
          expect(config.protectedPaths).toContain("Gemfile.lock");
        }

        if (packName === "next") {
          expect(config.protectedPaths).toContain("next.config.js");
        }

        if (packName === "react") {
          expect(config.protectedPaths).toContain("vite.config.*");
          expect(config.protectedPaths).toContain("dist/**");
        }

        if (packName === "node" || packName === "next" || packName === "react") {
          expect(config.protectedPaths.some((p: string) => p.includes("lock"))).toBe(true);
        }
      });

      it("PACK.md has valid frontmatter", () => {
        const content = readFileSync(join(packDir, "PACK.md"), "utf-8");
        expect(content).toMatch(/^---\n/);
        expect(content).toMatch(/name:\s*\w+/);
        expect(content).toMatch(/description:/);
        expect(content).toMatch(/stack:/);
        expect(content).toMatch(/version:/);
      });

      it("AGENTS.fragment.md contains stack-specific content", () => {
        const content = readFileSync(join(packDir, "AGENTS.fragment.md"), "utf-8");
        expect(content.length).toBeGreaterThan(100);

        if (packName === "rails") {
          expect(content.toLowerCase()).toContain("ruby");
        }
        if (packName === "next") {
          expect(content.toLowerCase()).toContain("react");
        }
        if (packName === "node") {
          expect(content.toLowerCase()).toContain("node");
        }
        if (packName === "react") {
          expect(content.toLowerCase()).toContain("react");
          expect(content).toContain("VITE_");
        }
      });
    });
  }

  it("all packs are documented", () => {
    const packDirs = readdirSync(PACKS_DIR).filter((f) => {
      const packPath = join(PACKS_DIR, f);
      return existsSync(join(packPath, "harness.json"));
    });

    for (const packName of packDirs) {
      expect(existsSync(join(PACKS_DIR, packName, "PACK.md"))).toBe(true);
    }
  });
});

describe("overlays", () => {
  for (const name of OVERLAYS) {
    describe(`${name} overlay`, () => {
      const dir = join(PACKS_DIR, name);

      it("has PACK.md marked kind: overlay", () => {
        const content = readFileSync(join(dir, "PACK.md"), "utf-8");
        expect(content).toMatch(/^---\n/);
        expect(content).toMatch(/name:\s*\w+/);
        expect(content).toMatch(/kind:\s*overlay/);
      });

      it("has a non-trivial AGENTS.fragment.md", () => {
        expect(readFileSync(join(dir, "AGENTS.fragment.md"), "utf-8").length).toBeGreaterThan(100);
      });

      it("has no harness.json (overlays do not change the config)", () => {
        expect(existsSync(join(dir, "harness.json"))).toBe(false);
      });
    });
  }

  it("tailwind has a fragment for each major version it detects", () => {
    for (const version of ["3", "4"]) {
      const content = readFileSync(join(PACKS_DIR, "tailwind", `AGENTS.v${version}.fragment.md`), "utf-8");
      expect(content).toContain(`Tailwind CSS v${version}`);
    }
  });

  it("frontend overlay covers React, HTML, CSS, accessibility and security", () => {
    const content = readFileSync(join(PACKS_DIR, "frontend", "AGENTS.fragment.md"), "utf-8");
    for (const heading of ["React components", "HTML semantics", "CSS", "Accessibility", "Security"]) {
      expect(content).toContain(`### ${heading}`);
    }
    expect(content).toContain("dangerouslySetInnerHTML");
  });
});

describe("pack config loads with loader", () => {
  for (const packName of REQUIRED_PACKS) {
    it(`${packName} pack loads through config loader`, () => {
      const packDir = join(PACKS_DIR, packName);
      const result = loadConfig(packDir);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.config.components.length).toBeGreaterThan(0);
        expect(result.config.approval.mode).toBe("required");
      }
    });
  }
});
