import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  collectTouchedPaths,
  findDisallowedPaths,
  freezeAllowedPaths,
  parseAllowedPathsEnv,
  parseNameStatusZ,
  parsePorcelainPathsZ,
  pathIsAllowed,
  validateAllowPathPattern,
} from "./allowed-paths.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

describe("validateAllowPathPattern", () => {
  it("accepts exact files, globs, and dotfile patterns", () => {
    expect(validateAllowPathPattern("src/auth/login.ts")).toEqual({ ok: true, pattern: "src/auth/login.ts" });
    expect(validateAllowPathPattern("src/**")).toEqual({ ok: true, pattern: "src/**" });
    expect(validateAllowPathPattern("*.test.ts")).toEqual({ ok: true, pattern: "*.test.ts" });
    expect(validateAllowPathPattern(".github/**")).toEqual({ ok: true, pattern: ".github/**" });
    expect(validateAllowPathPattern(".pi/harness.json")).toEqual({ ok: true, pattern: ".pi/harness.json" });
    expect(validateAllowPathPattern("  src/auth/**  ")).toEqual({ ok: true, pattern: "src/auth/**" });
    expect(validateAllowPathPattern("./src/**")).toEqual({ ok: true, pattern: "src/**" });
  });

  it("rejects empty, absolute, traversal, backslash, and control-byte patterns", () => {
    expect(validateAllowPathPattern("").ok).toBe(false);
    expect(validateAllowPathPattern("   ").ok).toBe(false);
    expect(validateAllowPathPattern("/etc/passwd").ok).toBe(false);
    expect(validateAllowPathPattern("C:/Windows").ok).toBe(false);
    expect(validateAllowPathPattern("..").ok).toBe(false);
    expect(validateAllowPathPattern("../foo").ok).toBe(false);
    expect(validateAllowPathPattern("foo/../bar").ok).toBe(false);
    expect(validateAllowPathPattern("foo\\bar").ok).toBe(false);
    expect(validateAllowPathPattern("src/\0secret").ok).toBe(false);
    expect(validateAllowPathPattern("src/\nsecret").ok).toBe(false);
    expect(validateAllowPathPattern("src//auth").ok).toBe(false);
    expect(validateAllowPathPattern("src/***").ok).toBe(false);
    expect(validateAllowPathPattern("src/[abc]").ok).toBe(false);
  });
});

describe("freezeAllowedPaths", () => {
  it("deduplicates normalized patterns and fails on the first invalid entry", () => {
    const frozen = freezeAllowedPaths(["src/**", "src/**", "./tests/**"]);
    expect(frozen).toEqual({ ok: true, allowedPaths: ["src/**", "tests/**"] });
    expect(freezeAllowedPaths(["src/**", "../etc"]).ok).toBe(false);
  });
});

describe("glob matching for allowed paths", () => {
  const allowed = ["src/**", "*.test.ts", ".github/**", ".pi/harness.json"];

  it("allows in-scope files including dotfiles", () => {
    expect(pathIsAllowed("src/auth/login.ts", allowed)).toBe(true);
    expect(pathIsAllowed("foo.test.ts", allowed)).toBe(true);
    expect(pathIsAllowed(".github/workflows/ci.yml", allowed)).toBe(true);
    expect(pathIsAllowed(".pi/harness.json", allowed)).toBe(true);
  });

  it("rejects out-of-scope files including unmatched dotfiles", () => {
    expect(pathIsAllowed("README.md", allowed)).toBe(false);
    expect(pathIsAllowed(".env", allowed)).toBe(false);
    expect(pathIsAllowed("docs/secret.md", allowed)).toBe(false);
  });
});

describe("NUL-delimited git parsers", () => {
  it("parses name-status -z including rename pairs and spaces", () => {
    const raw = "M\0file with space.txt\0R100\0old name.txt\0new name.txt\0A\0added.ts\0";
    expect(parseNameStatusZ(raw)).toEqual([
      "file with space.txt",
      "old name.txt",
      "new name.txt",
      "added.ts",
    ]);
  });

  it("parses porcelain -z rename pairs and special characters", () => {
    expect(parsePorcelainPathsZ('R  new name.ts\0old name.ts\0?? dir/with space/"q".txt\0')).toEqual([
      "new name.ts",
      "old name.ts",
      'dir/with space/"q".txt',
    ]);
  });
});

describe("parseAllowedPathsEnv", () => {
  it("parses a JSON array and rejects malformed stamps", () => {
    expect(parseAllowedPathsEnv(undefined)).toEqual({ ok: true, allowedPaths: [] });
    expect(parseAllowedPathsEnv('["src/**"]')).toEqual({ ok: true, allowedPaths: ["src/**"] });
    expect(parseAllowedPathsEnv("{]").ok).toBe(false);
    expect(parseAllowedPathsEnv('{"src":true}').ok).toBe(false);
  });
});

describe("collectTouchedPaths", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "allow-paths-"));
    git(root, "init");
    git(root, "config", "user.email", "allow@example.com");
    git(root, "config", "user.name", "Allow");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "a\n");
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("collects committed, renamed, spaced, deleted, and dirty paths", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    writeFileSync(join(root, "src", "a.ts"), "b\n");
    writeFileSync(join(root, "file with space.txt"), "s\n");
    git(root, "mv", "outside.txt", "src/moved.txt");
    git(root, "add", ".");
    git(root, "commit", "-m", "work");
    writeFileSync(join(root, "dirty.txt"), "d\n");

    const collected = collectTouchedPaths(root, base, [".pi/runs"]);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    expect(collected.paths).toEqual(
      expect.arrayContaining(["src/a.ts", "file with space.txt", "outside.txt", "src/moved.txt", "dirty.txt"])
    );
    expect(findDisallowedPaths(collected.paths, ["src/**"])).toEqual(
      expect.arrayContaining(["file with space.txt", "outside.txt", "dirty.txt"])
    );
  });

  it("records a symlink path rather than skipping it", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    symlinkSync("src/a.ts", join(root, "link-out"));
    git(root, "add", "link-out");
    git(root, "commit", "-m", "symlink");
    const collected = collectTouchedPaths(root, base);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    expect(collected.paths).toContain("link-out");
    expect(findDisallowedPaths(collected.paths, ["src/**"])).toContain("link-out");
  });
});
