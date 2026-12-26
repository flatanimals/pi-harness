import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { resetBudgetState } from "../extensions/budget-gate.js";
import {
  currentGitBranch,
  evaluateContainmentActivation,
  evaluateContainedBash,
  isLinkedGitWorktree,
  matchesAllowedCommand,
} from "./containment.js";
import { createContainedWorktree, pruneContainedWorktrees } from "./worktree.js";

const ENV_KEYS = [
  "PI_HARNESS_CONTAINED",
  "PI_HARNESS_BRANCH",
  "PI_HARNESS_RUN_ID",
  "PI_HARNESS_MAX_COST_USD",
  "PI_HARNESS_MAX_TURNS",
  "PI_HARNESS_MAX_WALL_CLOCK_MS",
  "PI_HARNESS_PUSH_BRANCH",
] as const;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "run@example.com");
  git(root, "config", "user.name", "Run");
  writeFileSync(join(root, "tracked.txt"), "v1\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-m", "init");
}

describe("containment activation", () => {
  let root: string;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "containment-"));
    initRepo(root);
    resetBudgetState();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    rmSync(root, { recursive: true, force: true });
    resetBudgetState();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("detects the primary checkout as not a linked worktree", () => {
    expect(isLinkedGitWorktree(root)).toBe(false);
    expect(currentGitBranch(root)).toBeTruthy();
  });

  it("detects a named contained worktree from git, not from env", () => {
    const created = createContainedWorktree(root, "runabc", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_BRANCH = "agent/forged";
    expect(isLinkedGitWorktree(created.worktree.path)).toBe(true);
    expect(currentGitBranch(created.worktree.path)).toBe("agent/runabc");
  });

  it("fails closed on the primary checkout even when containment env is forged", () => {
    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_BRANCH = "agent/forged";
    process.env.PI_HARNESS_RUN_ID = "forged";
    process.env.PI_HARNESS_MAX_COST_USD = "5";
    process.env.PI_HARNESS_MAX_TURNS = "50";
    process.env.PI_HARNESS_MAX_WALL_CLOCK_MS = "1800000";

    const activation = evaluateContainmentActivation({ cwd: root, hasUI: false });
    expect(activation.active).toBe(false);
    expect(activation.missing).toContain("linked-worktree");
    expect(activation.env.contained).toBe("1");
  });

  it("fails closed when the worktree branch is not agent/<runId>", () => {
    const created = createContainedWorktree(root, "runabc", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    git(created.worktree.path, "checkout", "-b", "feature/not-contained");
    process.env.PI_HARNESS_RUN_ID = "runabc";
    process.env.PI_HARNESS_MAX_COST_USD = "5";
    process.env.PI_HARNESS_MAX_TURNS = "50";
    process.env.PI_HARNESS_MAX_WALL_CLOCK_MS = "1800000";

    const activation = evaluateContainmentActivation({ cwd: created.worktree.path, hasUI: false });
    expect(activation.active).toBe(false);
    expect(activation.missing).toContain("branch");
  });
});

describe("contained bash policy", () => {
  const allow = {
    allowedCommands: ["npm run build"],
    isCheckCommand: (command: string) => command.trim() === "npm test",
    allowBranchPush: false,
  };

  it("allows read-only commands, configured checks, and allowlisted patterns", () => {
    expect(evaluateContainedBash("git status", allow).allow).toBe(true);
    expect(evaluateContainedBash("npm test", allow).allow).toBe(true);
    expect(evaluateContainedBash("npm run build", allow).allow).toBe(true);
  });

  it("allows git add and git commit without hook bypass", () => {
    expect(evaluateContainedBash("git add src/a.ts", allow).allow).toBe(true);
    expect(evaluateContainedBash("git commit -m 'contained'", allow).allow).toBe(true);
    expect(evaluateContainedBash("git add . && git commit -m ok", allow).allow).toBe(true);
  });

  it("blocks hook bypass, destructive commands, push, merge, and publish", () => {
    expect(evaluateContainedBash("git commit --no-verify -m x", allow).allow).toBe(false);
    expect(evaluateContainedBash("rm -rf src", allow).allow).toBe(false);
    expect(evaluateContainedBash("git push origin agent/runabc", allow).allow).toBe(false);
    expect(evaluateContainedBash("git merge main", allow).allow).toBe(false);
    expect(evaluateContainedBash("npm publish", allow).allow).toBe(false);
  });

  it("allows contained-branch push only when push is enabled", () => {
    expect(
      evaluateContainedBash("git push origin agent/runabc", { ...allow, allowBranchPush: true }).allow
    ).toBe(true);
  });

  it("matches allowlist wildcards", () => {
    expect(matchesAllowedCommand("npm run build --silent", ["npm run *"])).toBe(true);
    expect(matchesAllowedCommand("rm -rf src", ["npm run *"])).toBe(false);
  });
});

describe("contained git targeting", () => {
  let root: string;
  const allow = {
    allowedCommands: [] as string[],
    isCheckCommand: () => false,
    allowBranchPush: false,
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "containment-git-"));
    initRepo(root);
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    rmSync(root, { recursive: true, force: true });
  });

  it("blocks git writes that target the primary checkout from a contained worktree", () => {
    const created = createContainedWorktree(root, "escape1", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cwd = created.worktree.path;
    const opts = { ...allow, cwd, worktreeRoot: cwd };
    const primary = root;

    expect(evaluateContainedBash(`git -C ${primary} add tracked.txt`, opts).allow).toBe(false);
    expect(evaluateContainedBash(`git -C ${primary} commit -m pwn`, opts).allow).toBe(false);
    expect(
      evaluateContainedBash(
        `git --git-dir=${primary}/.git --work-tree=${primary} commit -m pwn`,
        opts
      ).allow
    ).toBe(false);
    expect(
      evaluateContainedBash(
        `GIT_DIR=${primary}/.git GIT_WORK_TREE=${primary} git commit -m pwn`,
        opts
      ).allow
    ).toBe(false);
  });

  it("still allows git add and git commit inside the contained worktree", () => {
    const created = createContainedWorktree(root, "escape2", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cwd = created.worktree.path;
    const opts = { ...allow, cwd, worktreeRoot: cwd };
    writeFileSync(join(cwd, "inside.txt"), "ok\n");
    expect(evaluateContainedBash("git add inside.txt", opts).allow).toBe(true);
    expect(evaluateContainedBash("git commit -m contained", opts).allow).toBe(true);
  });

  it("fails closed on git writes after an unresolvable cd", () => {
    const created = createContainedWorktree(root, "escape3", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cwd = created.worktree.path;
    const opts = { ...allow, cwd, worktreeRoot: cwd };
    expect(evaluateContainedBash("cd $HOME && git add tracked.txt", opts).allow).toBe(false);
    expect(evaluateContainedBash("cd - && git commit -m pwn", opts).allow).toBe(false);
    expect(evaluateContainedBash("cd ~ && git add tracked.txt", opts).allow).toBe(false);
    expect(evaluateContainedBash("cd && git add tracked.txt", opts).allow).toBe(false);
  });

  it("blocks git writes whose --git-dir is not the worktree git dir", () => {
    const created = createContainedWorktree(root, "escape4", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cwd = created.worktree.path;
    const opts = { ...allow, cwd, worktreeRoot: cwd };
    expect(
      evaluateContainedBash(`git --git-dir=${root}/.git add tracked.txt`, opts).allow
    ).toBe(false);
  });

  it("blocks git -c core.worktree targeting the primary checkout", () => {
    const created = createContainedWorktree(root, "escape5", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const cwd = created.worktree.path;
    const opts = { ...allow, cwd, worktreeRoot: cwd };
    expect(evaluateContainedBash(`git -c core.worktree=${root} add tracked.txt`, opts).allow).toBe(false);
  });
});
