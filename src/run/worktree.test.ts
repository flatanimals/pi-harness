import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  createContainedWorktree,
  pruneContainedWorktrees,
  removeCleanContainedWorktree,
  worktreeIsDirty,
  worktreeStatusSummary,
} from "./worktree.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

describe("contained worktree", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "contained-wt-"));
    git(root, "init");
    git(root, "config", "user.email", "run@example.com");
    git(root, "config", "user.name", "Run");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    rmSync(root, { recursive: true, force: true });
  });

  it("creates a named agent/<runId> branch instead of a detached HEAD", () => {
    const created = createContainedWorktree(root, "testrun1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(created.worktree.branch).toBe("agent/testrun1");
    const head = git(created.worktree.path, "rev-parse", "--abbrev-ref", "HEAD").trim();
    expect(head).toBe("agent/testrun1");
    expect(git(root, "branch", "--list", "agent/testrun1").trim()).toContain("agent/testrun1");

    const removed = removeCleanContainedWorktree(root, created.worktree.path);
    expect(removed.ok).toBe(true);
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(git(root, "branch", "--list", "agent/testrun1").trim()).toContain("agent/testrun1");
  });

  it("parses unstaged porcelain paths and honors ignorePrefixes", () => {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".pi", "runs"), { recursive: true });
    writeFileSync(join(root, "src", "foo.ts"), "v1\n");
    writeFileSync(join(root, ".pi", "runs", "keep.jsonl"), "{}\n");
    git(root, "add", "src/foo.ts", ".pi/runs/keep.jsonl");
    git(root, "commit", "-m", "tracked");

    writeFileSync(join(root, "src", "foo.ts"), "v2\n");
    writeFileSync(join(root, ".pi", "runs", "keep.jsonl"), "{\"n\":1}\n");

    expect(worktreeIsDirty(root, [".pi/runs"])).toBe(true);
    const outside = worktreeStatusSummary(root, [".pi/runs"]);
    expect(outside).toMatch(/(^|\n) M src\/foo\.ts(\n|$)/);
    expect(outside).not.toMatch(/(^|\n) M rc\/foo\.ts(\n|$)/);
    expect(outside).not.toContain(".pi/runs/keep.jsonl");

    git(root, "checkout", "--", "src/foo.ts");
    expect(worktreeIsDirty(root, [".pi/runs"])).toBe(false);
    expect(worktreeStatusSummary(root, [".pi/runs"])).toBe("");
    expect(worktreeIsDirty(root, [])).toBe(true);
    expect(worktreeStatusSummary(root, [])).toContain(".pi/runs/keep.jsonl");
  });

  it("detects a dirty worktree", () => {
    const created = createContainedWorktree(root, "dirty1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "leftover.txt"), "nope\n");
    expect(worktreeIsDirty(created.worktree.path)).toBe(true);
    const refused = removeCleanContainedWorktree(root, created.worktree.path);
    expect(refused.ok).toBe(false);
    expect(existsSync(created.worktree.path)).toBe(true);
  });

  it("prunes leftover contained worktrees and keeps agent/<runId> refs", () => {
    const created = createContainedWorktree(root, "prune1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "leftover.txt"), "keep-me\n");

    const result = pruneContainedWorktrees(root);
    expect(result.removed).toContain(created.worktree.path);
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(git(root, "branch", "--list", "agent/prune1").trim()).toContain("agent/prune1");
  });

  it("rejects an invalid baseRef", () => {
    const created = createContainedWorktree(root, "badref", "no-such-ref");
    expect(created.ok).toBe(false);
  });
});
