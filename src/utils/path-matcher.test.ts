import { describe, it, expect } from "vitest";
import { isPathProtected, isPathExempt } from "./path-matcher.js";

describe("isPathProtected", () => {
  const protectedPaths = [".env", ".git/", "node_modules/", "config/secrets/**"];

  it("matches exact file", () => {
    expect(isPathProtected(".env", protectedPaths)).toBe(".env");
  });

  it("matches directory prefix", () => {
    expect(isPathProtected(".git/config", protectedPaths)).toBe(".git/");
    expect(isPathProtected("node_modules/lodash/index.js", protectedPaths)).toBe(
      "node_modules/"
    );
  });

  it("matches glob pattern", () => {
    expect(isPathProtected("config/secrets/api.key", protectedPaths)).toBe(
      "config/secrets/**"
    );
    expect(isPathProtected("config/secrets/nested/key.pem", protectedPaths)).toBe(
      "config/secrets/**"
    );
  });

  it("returns null for non-protected paths", () => {
    expect(isPathProtected("src/index.ts", protectedPaths)).toBeNull();
    expect(isPathProtected("config/settings.json", protectedPaths)).toBeNull();
  });

  it("matches path containing protected substring", () => {
    expect(isPathProtected("path/to/.env", protectedPaths)).toBe(".env");
    // Note: node_modules/ matches at any level due to includes() check
    expect(isPathProtected("node_modules/lodash/index.js", protectedPaths)).toBe("node_modules/");
  });
});

describe("isPathExempt", () => {
  it("matches exact path", () => {
    expect(isPathExempt("docs/plans/001.md", ["docs/plans/001.md"])).toBe(true);
  });

  it("matches glob pattern", () => {
    expect(isPathExempt("docs/plans/001.md", ["docs/plans/**"])).toBe(true);
    expect(isPathExempt("docs/plans/nested/file.md", ["docs/plans/**"])).toBe(true);
  });

  it("returns false for non-exempt paths", () => {
    expect(isPathExempt("src/index.ts", ["docs/plans/**"])).toBe(false);
  });

  it("matches directory prefix", () => {
    expect(isPathExempt("docs/plans/file.md", ["docs/"])).toBe(true);
  });
});
