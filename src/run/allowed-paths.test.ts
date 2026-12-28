import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  collectTouchedPaths,
  evaluateAllowedPaths,
  findDisallowedPaths,
  listHiddenIndexPaths,
  freezeAllowedPaths,
  parseAllowedPathsEnv,
  parseNameStatusZ,
  parsePorcelainPathsZ,
  pathIsAllowed,
  readSessionAllowedPathState,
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
    const negated = validateAllowPathPattern("!src/**");
    expect(negated.ok).toBe(false);
    if (!negated.ok) expect(negated.error).toMatch(/must not start with '!'/);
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

  it("anchors allow-path globs and does not widen * or bare names", () => {
    expect(pathIsAllowed("src/nested/secret.ts", ["src/*"])).toBe(false);
    expect(pathIsAllowed("src/a.ts", ["src/*"])).toBe(true);
    expect(pathIsAllowed("lib/src/x.ts", ["src"])).toBe(false);
    expect(pathIsAllowed("src", ["src"])).toBe(true);
    expect(pathIsAllowed("src/nested/a.ts", ["src/"])).toBe(true);
    expect(pathIsAllowed("src/nested/a.ts", ["src/**"])).toBe(true);
    expect(pathIsAllowed("src/foo.test.ts", ["*.test.ts"])).toBe(false);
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

describe("readSessionAllowedPathState", () => {
  it("fails closed when provenance JSON is corrupt and the dedicated stamp is absent", () => {
    expect(
      readSessionAllowedPathState({
        PI_HARNESS_PROVENANCE: "{]",
      })
    ).toEqual({ allowedPaths: [], invalid: true });
    expect(
      readSessionAllowedPathState({
        PI_HARNESS_CONTAINED: "1",
        PI_HARNESS_PROVENANCE: "not-json",
      })
    ).toEqual({ allowedPaths: [], invalid: true });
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

  it("includes a committed file under runLog.dir even when that prefix is ignored for untracked artifacts", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    mkdirSync(join(root, ".pi", "runs"), { recursive: true });
    writeFileSync(join(root, ".pi", "runs", "payload.txt"), "p\n");
    git(root, "add", "-f", ".pi/runs/payload.txt");
    git(root, "commit", "-m", "force runlog");
    writeFileSync(join(root, ".pi", "runs", "runtime.json"), "{}\n");

    const collected = collectTouchedPaths(root, base, [".pi/runs"]);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    expect(collected.paths).toContain(".pi/runs/payload.txt");
    expect(collected.paths).not.toContain(".pi/runs/runtime.json");
    expect(findDisallowedPaths(collected.paths, ["src/**"])).toContain(".pi/runs/payload.txt");
  });

  it("collects newline filenames, typechanges, and multi-commit ranges", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    writeFileSync(join(root, "src", "a.ts"), "b\n");
    git(root, "add", "src/a.ts");
    git(root, "commit", "-m", "first");
    writeFileSync(join(root, "file\nname.txt"), "n\n");
    git(root, "add", "file\nname.txt");
    git(root, "commit", "-m", "newline");
    git(root, "rm", "src/a.ts");
    mkdirSync(join(root, "src"), { recursive: true });
    symlinkSync("../outside.txt", join(root, "src", "a.ts"));
    git(root, "add", "src/a.ts");
    git(root, "commit", "-m", "typechange");

    const collected = collectTouchedPaths(root, base);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;
    expect(collected.paths).toEqual(expect.arrayContaining(["src/a.ts", "file\nname.txt"]));
  });
});

describe("evaluateAllowedPaths symlink targets", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "allow-symlinks-"));
    git(root, "init");
    git(root, "config", "user.email", "allow@example.com");
    git(root, "config", "user.name", "Allow");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "b.ts"), "b\n");
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("blocks symlinks whose targets leave the repo or the allow-path scope", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    symlinkSync("../outside.txt", join(root, "src", "escape-link"));
    git(root, "add", "src/escape-link");
    git(root, "commit", "-m", "escape");
    const escaped = evaluateAllowedPaths({ cwd: root, baseCommit: base, allowedPaths: ["src/**"] });
    expect(escaped.disallowedPaths).toContain("src/escape-link");

    git(root, "reset", "--hard", base);
    symlinkSync("/etc/passwd", join(root, "src", "abs-link"));
    git(root, "add", "src/abs-link");
    git(root, "commit", "-m", "absolute");
    const absolute = evaluateAllowedPaths({ cwd: root, baseCommit: base, allowedPaths: ["src/**"] });
    expect(absolute.disallowedPaths).toContain("src/abs-link");
  });

  it("allows a symlink whose target stays inside --allow-path", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    symlinkSync("./b.ts", join(root, "src", "a-link"));
    git(root, "add", "src/a-link");
    git(root, "commit", "-m", "in scope link");
    const report = evaluateAllowedPaths({ cwd: root, baseCommit: base, allowedPaths: ["src/**"] });
    expect(report.disallowedPaths).toEqual([]);
    expect(report.error).toBeUndefined();
  });

  it("still blocks a committed escaping symlink when the worktree file is replaced and assume-unchanged", () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    symlinkSync("../outside.txt", join(root, "src", "escape"));
    git(root, "add", "src/escape");
    git(root, "commit", "-m", "escape");
    unlinkSync(join(root, "src", "escape"));
    writeFileSync(join(root, "src", "escape"), "regular\n");
    git(root, "update-index", "--assume-unchanged", "src/escape");
    const report = evaluateAllowedPaths({ cwd: root, baseCommit: base, allowedPaths: ["src/**"] });
    expect(report.disallowedPaths).toContain("src/escape");
  });
});

describe("listHiddenIndexPaths", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "allow-hidden-"));
    git(root, "init");
    git(root, "config", "user.email", "allow@example.com");
    git(root, "config", "user.name", "Allow");
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("lists assume-unchanged and skip-worktree paths", () => {
    git(root, "update-index", "--assume-unchanged", "outside.txt");
    expect(listHiddenIndexPaths(root)).toEqual({ ok: true, paths: ["outside.txt"] });
    git(root, "update-index", "--no-assume-unchanged", "outside.txt");
    git(root, "update-index", "--skip-worktree", "outside.txt");
    expect(listHiddenIndexPaths(root)).toEqual({ ok: true, paths: ["outside.txt"] });
  });
});
