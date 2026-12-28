import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isPathProtected, isPathExempt, isPathInsideRoot, allowPathMatchesPattern } from "./path-matcher.js";

describe("isPathProtected", () => {
  const protectedPaths = [".env", ".git/", "node_modules/", ".pi/harness.json", "harness.json", "config/secrets/**"];

  it("matches exact file", () => {
    expect(isPathProtected(".env", protectedPaths)).toBe(".env");
    expect(isPathProtected(".pi/harness.json", protectedPaths)).toBe(".pi/harness.json");
    expect(isPathProtected("harness.json", protectedPaths)).toBe("harness.json");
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
    // Patterns without a slash match a path component at any depth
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

describe("isPathProtected with a session cwd", () => {
  const protectedPaths = [".env", ".git/", "node_modules/", "*.lock", "config/secrets/**", "db/schema.rb", "/build"];
  let repo: string;

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "path-matcher-"));
    mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    symlinkSync(join(repo, ".git"), join(repo, "gitlink"));
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it.each([
    [() => join(repo, ".git", "hooks", "pre-commit"), ".git/"],
    [() => join(repo, ".env"), ".env"],
    [() => join(repo, "sub", "yarn.lock"), "*.lock"],
    [() => "./.git/config", ".git/"],
    [() => "@.env", ".env"],
    [() => "src/../.git/config", ".git/"],
    [() => "gitlink/hooks/pre-commit", ".git/"],
    [() => "packages/a/node_modules/x/index.js", "node_modules/"],
    [() => "packages/a/.env", ".env"],
    [() => "deep/nested/Gemfile.lock", "*.lock"],
    [() => "config/secrets", "config/secrets/**"],
    [() => "db/schema.rb", "db/schema.rb"],
    [() => "build/out.js", "/build"],
    [() => ".git", ".git/"],
  ])("protects %s", (path, pattern) => {
    expect(isPathProtected(path(), protectedPaths, repo)).toBe(pattern);
  });

  it.each([
    "config/.env.example",
    "app/.envrc",
    ".env.sample",
    ".gitignore",
    ".github/workflows/ci.yml",
    "src/index.ts",
    "lock",
    "yarn.lock.md",
    "src/db/schema.rb",
    "src/build/out.js",
    "config/secrets-template.json",
  ])("does not protect %s", (path) => {
    expect(isPathProtected(path, protectedPaths, repo)).toBeNull();
  });

  it("applies unanchored patterns to paths outside the repo", () => {
    expect(isPathProtected("/elsewhere/project/.env", protectedPaths, repo)).toBe(".env");
  });

  it("does not apply anchored patterns to paths outside the repo", () => {
    expect(isPathProtected("/elsewhere/db/schema.rb", protectedPaths, repo)).toBeNull();
  });
});

describe("isPathExempt with a session cwd", () => {
  it("matches absolute paths inside the repo", () => {
    expect(isPathExempt("/repo/docs/plans/001.md", ["docs/plans/**"], "/repo")).toBe(true);
  });

  it("matches unanchored globs at any depth", () => {
    expect(isPathExempt("docs/guide/intro.md", ["*.md"], "/repo")).toBe(true);
    expect(isPathExempt("src/index.ts", ["*.md"], "/repo")).toBe(false);
  });

  it("does not exempt paths that escape the planDir", () => {
    expect(isPathExempt("docs/plans/../../src/index.ts", ["docs/plans/**"], "/repo")).toBe(false);
  });
});

describe("allowPathMatchesPattern", () => {
  it("matches exact files, globs, and dotfiles without ignoring leading dots", () => {
    expect(allowPathMatchesPattern("src/auth/login.ts", "src/auth/**")).toBe(true);
    expect(allowPathMatchesPattern("src/auth/nested/a.ts", "src/**")).toBe(true);
    expect(allowPathMatchesPattern("foo.test.ts", "*.test.ts")).toBe(true);
    expect(allowPathMatchesPattern("src/foo.test.ts", "**/*.test.ts")).toBe(true);
    expect(allowPathMatchesPattern(".github/workflows/ci.yml", ".github/**")).toBe(true);
    expect(allowPathMatchesPattern(".pi/harness.json", ".pi/harness.json")).toBe(true);
    expect(allowPathMatchesPattern("src/index.ts", "src/auth/**")).toBe(false);
    expect(allowPathMatchesPattern("../secret", "src/**")).toBe(false);
  });

  it("anchors patterns to the repo root and does not widen * across segments", () => {
    expect(allowPathMatchesPattern("src/nested/secret.ts", "src/*")).toBe(false);
    expect(allowPathMatchesPattern("src/a.ts", "src/*")).toBe(true);
    expect(allowPathMatchesPattern("lib/src/x.ts", "src")).toBe(false);
    expect(allowPathMatchesPattern("src", "src")).toBe(true);
    expect(allowPathMatchesPattern("src/nested/a.ts", "src/")).toBe(true);
    expect(allowPathMatchesPattern("src/nested/a.ts", "src/**")).toBe(true);
    expect(allowPathMatchesPattern("src/foo.test.ts", "*.test.ts")).toBe(false);
    expect(allowPathMatchesPattern("README.md", "*.md")).toBe(true);
    expect(allowPathMatchesPattern("docs/README.md", "*.md")).toBe(false);
    expect(allowPathMatchesPattern("docs/README.md", "**/*.md")).toBe(true);
  });

  it("rejects a pathological star pattern in well under 50ms", () => {
    const started = Date.now();
    expect(allowPathMatchesPattern("a".repeat(240), "*a*a*a*a*a*a*a*a*a*a*b")).toBe(false);
    expect(Date.now() - started).toBeLessThan(50);
  });
});

describe("isPathInsideRoot", () => {
  it("accepts nested paths that do not exist yet and rejects escapes", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "inside-root-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "outside-root-")));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "a.ts"), "x\n");
      symlinkSync(outside, join(root, "outlink"));
      expect(isPathInsideRoot("src/nested/new.ts", root, root)).toBe(true);
      expect(isPathInsideRoot(join(root, "src", "a.ts"), root, root)).toBe(true);
      expect(isPathInsideRoot("../outside.txt", root, root)).toBe(false);
      expect(isPathInsideRoot(join(outside, "x.txt"), root, root)).toBe(false);
      expect(isPathInsideRoot("outlink/x.txt", root, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
