import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { resetTrustWarnings } from "./effective-config.js";
import refGuard, { evaluateRefGuardCommand } from "./ref-guard.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function setup(repo: string, hasUI: boolean, trusted = true) {
  const handlers = new Map<string, Handler>();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, h),
    events: { emit: vi.fn(), on: vi.fn() },
  };
  refGuard(api as unknown as Parameters<typeof refGuard>[0]);
  const ctx = {
    cwd: repo,
    isProjectTrusted: () => trusted,
    hasUI,
    ui: { notify: vi.fn() },
  };
  const call = (command: string) =>
    handlers.get("tool_call")!({ toolName: "bash", toolCallId: "t1", input: { command } }, ctx);
  return { call, ctx, events: api.events };
}

describe("evaluateRefGuardCommand", () => {
  const base = {
    cwd: "/tmp",
    protectedRefs: ["main", "master", "release/*"],
    blockMerge: true,
    blockPublish: true,
    allowBranchPush: false,
    branch: "agent/run1",
  };

  it.each([
    "git push origin main",
    "git checkout main",
    "git switch main",
    "git merge origin/main",
    "gh pr merge 12",
    "gh api -X PUT repos/x/y/pulls/1/merge",
    "gh api repos/x/y/pulls/1/merge --method PUT",
    "git pull origin main",
    "git switch -",
    "git checkout -",
    "git switch @{-1}",
    "npm publish",
    "docker push example/app:latest",
  ])("blocks %s", (command) => {
    expect(evaluateRefGuardCommand(command, base).block).toBe(true);
  });

  it("does not treat git checkout -- file as a protected branch switch", () => {
    expect(evaluateRefGuardCommand("git checkout -- file.txt", base).block).toBe(false);
    expect(evaluateRefGuardCommand("git checkout HEAD -- file.txt", base).block).toBe(false);
  });

  it("allows creating a non-protected branch", () => {
    expect(evaluateRefGuardCommand("git checkout -b feature/x", base).block).toBe(false);
    expect(evaluateRefGuardCommand("git switch -c feature/x", base).block).toBe(false);
  });

  it("does not treat git push origin agent/<runId> as a protected-ref push", () => {
    const decision = evaluateRefGuardCommand("git push origin agent/run1", {
      ...base,
      allowBranchPush: true,
    });
    expect(decision.block).toBe(false);
  });

  it("blocks in-session push of agent/<runId> when push is not enabled", () => {
    const decision = evaluateRefGuardCommand("git push origin agent/run1", base);
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/in-session git push/);
  });

  it.each([
    "npx npm publish",
    "npx -y npm publish",
    "pnpx npm publish",
    "bunx npm publish",
    "npx --yes gh pr merge 1",
    "npm exec -- npm publish",
    "pnpm dlx npm publish",
    "yarn dlx npm publish",
  ])("unwraps package runners and blocks %s", (command) => {
    expect(evaluateRefGuardCommand(command, base).block).toBe(true);
  });

  it.each([
    "env -S 'git push origin main'",
    "env -iS 'git push origin main'",
    "env -0S 'npm publish'",
    "env -iS 'npm publish'",
  ])("unwraps env split-string clusters and blocks %s", (command) => {
    expect(evaluateRefGuardCommand(command, base).block).toBe(true);
  });
});

describe("ref-guard commit targeting", () => {
  let repo: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "ref-guard-commit-")));
    git(repo, "init");
    git(repo, "config", "user.email", "guard@example.com");
    git(repo, "config", "user.name", "Guard");
    writeFileSync(join(repo, "tracked.txt"), "v1\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "-m", "init");
  });

  afterEach(() => {
    spawnSync("git", ["worktree", "prune"], { cwd: repo });
    rmSync(repo, { recursive: true, force: true });
  });

  it("blocks a plain git commit when the session HEAD is a protected ref", () => {
    const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).stdout.trim();
    const decision = evaluateRefGuardCommand("git commit -m clean", {
      cwd: repo,
      protectedRefs: ["main", "master", "release/*", branch],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: false,
      branch,
    });
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/protected ref/);
  });

  it("allows a plain git commit on a non-protected session branch", () => {
    git(repo, "checkout", "-b", "agent/runx");
    const decision = evaluateRefGuardCommand("git commit -m clean", {
      cwd: repo,
      protectedRefs: ["main", "master", "release/*"],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: false,
      branch: "agent/runx",
    });
    expect(decision.block).toBe(false);
  });

  it("blocks git -C commit when the redirected target HEAD is a protected ref", () => {
    const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).stdout.trim();
    const decision = evaluateRefGuardCommand(`git -C ${repo} commit -m pwn`, {
      cwd: repo,
      protectedRefs: ["main", "master", "release/*"],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: false,
      branch,
    });
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/protected ref/);
  });

  it("blocks --git-dir/--work-tree and GIT_DIR/GIT_WORK_TREE commits onto a protected primary HEAD", () => {
    const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).stdout.trim();
    const wt = mkdtempSync(join(tmpdir(), "ref-guard-wt-"));
    rmSync(wt, { recursive: true, force: true });
    git(repo, "worktree", "add", "-b", "agent/runx", wt, "HEAD");
    const options = {
      cwd: wt,
      protectedRefs: ["main", "master", "release/*", branch],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: false,
      branch: "agent/runx",
    };
    expect(
      evaluateRefGuardCommand(
        `git --git-dir=${repo}/.git --work-tree=${repo} commit -m pwn`,
        options
      ).block
    ).toBe(true);
    expect(
      evaluateRefGuardCommand(
        `GIT_DIR=${repo}/.git GIT_WORK_TREE=${repo} git commit -m pwn`,
        options
      ).block
    ).toBe(true);
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo });
  });

  it("blocks git -C primary commit from a linked worktree on a feature branch", () => {
    const branch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).stdout.trim();
    const wt = mkdtempSync(join(tmpdir(), "ref-guard-wt-"));
    rmSync(wt, { recursive: true, force: true });
    git(repo, "worktree", "add", "-b", "agent/runx", wt, "HEAD");
    const decision = evaluateRefGuardCommand(`git -C ${repo} commit -m pwn`, {
      cwd: wt,
      protectedRefs: ["main", "master", "release/*", branch],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: false,
      branch: "agent/runx",
    });
    expect(decision.block).toBe(true);
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo });
  });

  it("blocks git -C primary push origin when the target HEAD is a protected ref", () => {
    const primaryBranch = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo,
      encoding: "utf-8",
    }).stdout.trim();
    const wt = mkdtempSync(join(tmpdir(), "ref-guard-push-"));
    rmSync(wt, { recursive: true, force: true });
    git(repo, "worktree", "add", "-b", "agent/run1", wt, "HEAD");
    const decision = evaluateRefGuardCommand(`git -C ${repo} push origin`, {
      cwd: wt,
      protectedRefs: ["main", "master", "release/*", primaryBranch],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: true,
      branch: "agent/run1",
    });
    expect(decision.block).toBe(true);
    expect(decision.reason).toMatch(/protected ref/);

    const allowed = evaluateRefGuardCommand("git push origin agent/run1", {
      cwd: wt,
      protectedRefs: ["main", "master", "release/*", primaryBranch],
      blockMerge: true,
      blockPublish: true,
      allowBranchPush: true,
      branch: "agent/run1",
    });
    expect(allowed.block).toBe(false);
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo });
  });
});

describe("ref-guard extension", () => {
  let repo: string;
  let originalCwd: string;
  const originalPush = process.env.PI_HARNESS_PUSH_BRANCH;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "ref-guard-")));
    git(repo, "init");
    git(repo, "config", "user.email", "guard@example.com");
    git(repo, "config", "user.name", "Guard");
    writeFileSync(join(repo, "tracked.txt"), "v1\n");
    git(repo, "add", "tracked.txt");
    git(repo, "commit", "-m", "init");
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({}));
    originalCwd = process.cwd();
    process.chdir(repo);
    clearConfigCache();
    resetTrustWarnings();
    delete process.env.PI_HARNESS_PUSH_BRANCH;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
    if (originalPush === undefined) delete process.env.PI_HARNESS_PUSH_BRANCH;
    else process.env.PI_HARNESS_PUSH_BRANCH = originalPush;
  });

  it("blocks protected operations when hasUI is false", async () => {
    const { call, events } = setup(repo, false);
    const result = await call("git push origin main");
    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect(events.emit).toHaveBeenCalledWith(
      "pi-harness:block",
      expect.objectContaining({ source: "ref-guard", tool: "bash" })
    );
  });

  it("does not require PI_HARNESS_CONTAINED for a raw headless session", async () => {
    delete process.env.PI_HARNESS_CONTAINED;
    const { call } = setup(repo, false);
    expect(await call("git checkout main")).toEqual(expect.objectContaining({ block: true }));
    expect(await call("npm publish")).toEqual(expect.objectContaining({ block: true }));
  });

  it("leaves interactive sessions (hasUI true) unaffected", async () => {
    const { call, events } = setup(repo, true);
    expect(await call("git push origin main")).toBeUndefined();
    expect(await call("git merge origin/main")).toBeUndefined();
    expect(await call("npm publish")).toBeUndefined();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it("honors refGuard.enabled false in a trusted project", async () => {
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ refGuard: { enabled: false } }));
    clearConfigCache();
    const { call } = setup(repo, false, true);
    expect(await call("git push origin main")).toBeUndefined();
  });

  it("ignores refGuard.enabled false in an untrusted project", async () => {
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ refGuard: { enabled: false } }));
    clearConfigCache();
    const { call } = setup(repo, false, false);
    expect(await call("git push origin main")).toEqual(expect.objectContaining({ block: true }));
  });
});
