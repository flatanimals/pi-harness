import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  bootstrapWorktreeNodeModules,
  createContainedWorktree,
  createDetachedVerificationWorktree,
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
    expect(created.worktree.path).toBe(realpathSync(created.worktree.path));
    const listed = git(root, "worktree", "list", "--porcelain");
    expect(listed).toContain(`worktree ${created.worktree.path}`);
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

  it("removes a worktree whose only leftovers are ignored run-log files", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), "{}\n");
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "harness");
    const created = createContainedWorktree(root, "runlog1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    mkdirSync(join(created.worktree.path, ".pi", "runs"), { recursive: true });
    writeFileSync(join(created.worktree.path, ".pi", "runs", "runlog1.jsonl"), "{}\n");
    expect(worktreeIsDirty(created.worktree.path)).toBe(false);
    const removed = removeCleanContainedWorktree(root, created.worktree.path);
    expect(removed.ok).toBe(true);
    expect(existsSync(created.worktree.path)).toBe(false);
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

  it("symlinks gitignored node_modules and keeps git status clean", () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-m", "ignore");
    mkdirSync(join(root, "node_modules", "vitest"), { recursive: true });
    writeFileSync(join(root, "node_modules", "vitest", "marker.txt"), "keep-me\n");

    const created = createContainedWorktree(root, "nm1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    expect(bootstrapWorktreeNodeModules(root, created.worktree.path)).toBe(true);
    expect(lstatSync(join(created.worktree.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(created.worktree.path, "node_modules", "vitest", "marker.txt"), "utf-8")).toBe(
      "keep-me\n"
    );
    expect(git(created.worktree.path, "status", "--porcelain").trim()).toBe("");
    expect(worktreeIsDirty(created.worktree.path)).toBe(false);

    const removed = removeCleanContainedWorktree(root, created.worktree.path);
    expect(removed.ok).toBe(true);
    expect(readFileSync(join(root, "node_modules", "vitest", "marker.txt"), "utf-8")).toBe("keep-me\n");
    expect(readdirSync(join(root, "node_modules", "vitest"))).toContain("marker.txt");
  });

  it("does not symlink node_modules when git tracks that path", () => {
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "node_modules", "tracked.txt"), "tracked\n");
    git(root, "add", "node_modules/tracked.txt");
    git(root, "commit", "-m", "track modules");

    const created = createContainedWorktree(root, "nm2", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(bootstrapWorktreeNodeModules(root, created.worktree.path)).toBe(false);
  });

  it("prune unlinks the worktree node_modules symlink without deleting the primary tree", () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-m", "ignore");
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

    const created = createContainedWorktree(root, "nmprune", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(bootstrapWorktreeNodeModules(root, created.worktree.path)).toBe(true);
    writeFileSync(join(created.worktree.path, "leftover.txt"), "dirty\n");

    const result = pruneContainedWorktrees(root);
    expect(result.removed).toContain(created.worktree.path);
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(readFileSync(join(root, "node_modules", "pkg", "index.js"), "utf-8")).toBe(
      "module.exports = 1;\n"
    );
  });
});

describe("verification worktree", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "verify-wt-"));
    git(root, "init");
    git(root, "config", "user.email", "run@example.com");
    git(root, "config", "user.name", "Run");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    rmSync(root, { recursive: true, force: true });
  });

  it("creates and cleans up a detached verification worktree", () => {
    const head = git(root, "rev-parse", "HEAD").trim();
    const created = createDetachedVerificationWorktree(root, head);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(existsSync(join(created.worktree.path, "tracked.txt"))).toBe(true);
    created.worktree.cleanup();
    expect(existsSync(created.worktree.path)).toBe(false);
  });

  it("spawns verification git helpers with includeProviderKeys false", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const runSource = readFileSync(join(dir, "worktree.ts"), "utf-8");
    const evalSource = readFileSync(join(dir, "../eval/worktree.ts"), "utf-8");
    expect(runSource).toContain("verificationGit");
    expect(runSource).toContain("spawnChildEnv({ includeProviderKeys: options?.includeProviderKeys ?? false })");
    expect(runSource).toContain("return git(cwd, args, { includeProviderKeys: false })");
    expect(evalSource).toContain("spawnChildEnv({ includeProviderKeys: false })");
    expect(evalSource).not.toMatch(/spawnChildEnv\(\)/);
  });
});
