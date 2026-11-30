import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { getUnpushedDiff } from "./git-diff.js";

describe("getUnpushedDiff", () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `pi-push-diff-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init"], { cwd: dir });
    spawnSync("git", ["config", "user.email", "t@t.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "t"], { cwd: dir });
    writeFileSync(join(dir, "a.txt"), "a\n");
    spawnSync("git", ["add", "a.txt"], { cwd: dir });
    spawnSync("git", ["commit", "-m", "init"], { cwd: dir });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("with no remotes, falls back to scanning commits not on any remote ref", () => {
    writeFileSync(join(dir, "b.txt"), "secret-looking-but-clean\n");
    spawnSync("git", ["add", "b.txt"], { cwd: dir });
    spawnSync("git", ["commit", "-m", "local"], { cwd: dir });

    // No upstream / origin/HEAD → rev-list HEAD --not --remotes returns local commits
    const diff = getUnpushedDiff(dir);
    expect(diff).toContain("b.txt");
  });

  it("returns empty when HEAD is fully on a remote-tracking ref", () => {
    // Simulate a remote-tracking ref at HEAD so --not --remotes is empty
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: dir });
    const diff = getUnpushedDiff(dir);
    expect(diff).toBe("");
  });

  it("uses origin/HEAD merge-base when upstream is missing", () => {
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: dir });
    spawnSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: dir,
    });
    writeFileSync(join(dir, "c.txt"), "c\n");
    spawnSync("git", ["add", "c.txt"], { cwd: dir });
    spawnSync("git", ["commit", "-m", "ahead"], { cwd: dir });

    const diff = getUnpushedDiff(dir);
    expect(diff).toContain("c.txt");
  });

  it("fails closed outside a git repo", () => {
    const bare = join(tmpdir(), `pi-not-git-${Date.now()}`);
    mkdirSync(bare, { recursive: true });
    try {
      expect(() => getUnpushedDiff(bare)).toThrow(/cannot determine unpushed commits|Refusing to push/);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
