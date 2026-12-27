import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  analyzeCheckoutOrSwitch,
  analyzeGitOps,
  analyzePush,
  collectGitInvocations,
  refMatchesProtected,
  resolveGitInvocationRepo,
} from "./git-ops.js";
import { splitCommands } from "../utils/shell.js";
import { setActiveRunChildEnv } from "../run/child-env.js";

describe("analyzeGitOps", () => {
  it("detects git commit", () => {
    const r = analyzeGitOps('git commit -m "msg"');
    expect(r.isCommit).toBe(true);
    expect(r.isPush).toBe(false);
  });

  it("detects git commit -a", () => {
    const r = analyzeGitOps('git commit -am "msg"');
    expect(r.isCommit).toBe(true);
  });

  it("detects git -C path commit", () => {
    const r = analyzeGitOps('git -C /tmp/repo commit -m "msg"');
    expect(r.isCommit).toBe(true);
  });

  it("detects git push", () => {
    const r = analyzeGitOps("git push origin HEAD");
    expect(r.isPush).toBe(true);
  });

  it("detects commit in chained commands", () => {
    const r = analyzeGitOps('git add . && git commit -m "x" && echo done');
    expect(r.isCommit).toBe(true);
    expect(splitCommands('git add . && git commit -m "x"').length).toBe(2);
  });

  it("detects --no-verify bypass", () => {
    const r = analyzeGitOps('git commit --no-verify -m "x"');
    expect(r.hasHookBypass).toBe(true);
    expect(r.bypassReasons.some((b) => b.includes("--no-verify"))).toBe(true);
  });

  it("detects core.hooksPath bypass", () => {
    const r = analyzeGitOps('git -c core.hooksPath=/dev/null commit -m "x"');
    expect(r.isCommit).toBe(true);
    expect(r.hasHookBypass).toBe(true);
    expect(r.bypassReasons.some((b) => b.includes("hooksPath"))).toBe(true);
  });

  it("detects GIT_CONFIG_* env trick", () => {
    const r = analyzeGitOps('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m "x"');
    expect(r.isCommit).toBe(true);
    expect(r.hasHookBypass).toBe(true);
  });

  it("does not flag read-only git", () => {
    const r = analyzeGitOps("git status && git diff");
    expect(r.isCommit).toBe(false);
    expect(r.isPush).toBe(false);
    expect(r.hasHookBypass).toBe(false);
    expect(r.isGit).toBe(true);
  });

  it("detects PI_HARNESS_SKIP_SCAN on git commands", () => {
    const r = analyzeGitOps('PI_HARNESS_SKIP_SCAN=1 git commit -m "x"');
    expect(r.setsSkipScan).toBe(true);
    expect(r.isGit).toBe(true);
    expect(r.isCommit).toBe(true);
    expect(r.bypassReasons).toContain("PI_HARNESS_SKIP_SCAN");
  });
});

describe("analyzeGitOps (characterization: must keep working)", () => {
  it.each([
    ["git commit -m x", { isCommit: true, isPush: false, hasHookBypass: false }],
    ["git push origin main", { isCommit: false, isPush: true, hasHookBypass: false }],
    ["git --no-pager commit -m x", { isCommit: true, hasHookBypass: false }],
    ["git -C /r -c user.name=x commit -m y", { isCommit: true, hasHookBypass: false }],
    ["cd repo && git push", { isPush: true }],
    ["git push; git status", { isPush: true }],
    ["git commit -m x | cat", { isCommit: true }],
    ["git commit -m x 2>&1", { isCommit: true, hasHookBypass: false }],
    ["env FOO=1 git commit -m x", { isCommit: true, hasHookBypass: false }],
    ["sudo git push --no-verify", { isPush: true, hasHookBypass: true }],
    ["git commit -n -m x", { isCommit: true, hasHookBypass: true }],
    ["git -ccore.hooksPath=/x commit -m y", { isCommit: true, hasHookBypass: true }],
    ["HUSKY=0 git commit -m x", { isCommit: true, hasHookBypass: true }],
    [`GIT_CONFIG_PARAMETERS="'core.hooksPath=/x'" git commit -m y`, { isCommit: true, hasHookBypass: true }],
    ["export PI_HARNESS_SKIP_SCAN=1; git commit -m x", { isCommit: true, setsSkipScan: true, hasHookBypass: true }],
    ["git log --no-verify", { isCommit: false, isPush: false, hasHookBypass: false, isGit: true }],
    ["HUSKY=0 npm test", { isGit: false, hasHookBypass: false }],
    ["echo hello", { isGit: false, isCommit: false }],
  ])("%j", (command, expected) => {
    expect(analyzeGitOps(command)).toEqual(expect.objectContaining(expected));
  });

  it("lists subcommands in order", () => {
    expect(analyzeGitOps("git add . && git commit -m x && git push").subcommands).toEqual(["add", "commit", "push"]);
  });

  it("names each bypass", () => {
    expect(analyzeGitOps("HUSKY=0 git commit --no-verify -m x").bypassReasons).toEqual(
      expect.arrayContaining(["--no-verify", "HUSKY=0"])
    );
  });
});

describe("analyzeGitOps (shared shell parser)", () => {
  it.each([
    ["echo $(git commit --no-verify -m x)", "command substitution"],
    ["sh -c 'git commit --no-verify -m x'", "sh -c"],
    ["eval git push --no-verify", "eval"],
    ["git commit -nm x", "-n in a short-flag cluster"],
    [`git -c "core.hooksPath=/dev/null" commit -m x`, "quoted -c value"],
  ])("detects a hook bypass in %j (%s)", (command) => {
    const r = analyzeGitOps(command);
    expect(r.isCommit || r.isPush).toBe(true);
    expect(r.hasHookBypass).toBe(true);
  });

  it.each([
    [`git commit -m "docs: explain --no-verify"`, "flag text inside a commit message"],
    [`git commit -m "HUSKY=0 is not supported"`, "env-like text inside a commit message"],
    [`git commit -m "core.hooksPath=x in docs"`, "config-like text inside a commit message"],
  ])("does not report a bypass for %j (%s)", (command) => {
    const r = analyzeGitOps(command);
    expect(r.isCommit).toBe(true);
    expect(r.hasHookBypass).toBe(false);
  });

  it("does not treat a skip-scan mention in a message as setting it", () => {
    expect(analyzeGitOps(`git commit -m "document PI_HARNESS_SKIP_SCAN=1"`).setsSkipScan).toBe(false);
  });

  it("still detects PI_HARNESS_SKIP_SCAN with a quoted value", () => {
    expect(analyzeGitOps(`PI_HARNESS_SKIP_SCAN="1" git commit -m x`).setsSkipScan).toBe(true);
  });

  it("ignores git commands inside heredoc bodies", () => {
    const r = analyzeGitOps("cat > notes.md <<'EOF'\ngit push --no-verify\nEOF");
    expect(r.isGit).toBe(false);
    expect(r.hasHookBypass).toBe(false);
  });

  it("does not treat git as an argument of another command as a git invocation", () => {
    const r = analyzeGitOps("echo git commit --no-verify");
    expect(r.isGit).toBe(false);
    expect(r.hasHookBypass).toBe(false);
  });
});

describe("checkout / switch / push ref parsing", () => {
  it("treats git checkout -- file as a file restore", () => {
    expect(analyzeCheckoutOrSwitch("checkout", ["--", "file.txt"])).toEqual({ kind: "file-restore" });
  });

  it("treats git checkout HEAD -- file as a file restore", () => {
    expect(analyzeCheckoutOrSwitch("checkout", ["HEAD", "--", "file.txt"])).toEqual({
      kind: "file-restore",
    });
  });

  it("treats git checkout main as a branch switch", () => {
    expect(analyzeCheckoutOrSwitch("checkout", ["main"])).toEqual({ kind: "switch", target: "main" });
  });

  it("treats git switch main as a branch switch", () => {
    expect(analyzeCheckoutOrSwitch("switch", ["main"])).toEqual({ kind: "switch", target: "main" });
  });

  it("treats previous-branch aliases as switch targets", () => {
    expect(analyzeCheckoutOrSwitch("switch", ["-"])).toEqual({ kind: "switch", target: "-" });
    expect(analyzeCheckoutOrSwitch("checkout", ["-"])).toEqual({ kind: "switch", target: "-" });
    expect(analyzeCheckoutOrSwitch("switch", ["@{-1}"])).toEqual({ kind: "switch", target: "@{-1}" });
  });

  it("treats git checkout -b and git switch -c as branch create", () => {
    expect(analyzeCheckoutOrSwitch("checkout", ["-b", "agent/xyz"])).toEqual({
      kind: "create-branch",
      newBranch: "agent/xyz",
    });
    expect(analyzeCheckoutOrSwitch("switch", ["-c", "feature/x"])).toEqual({
      kind: "create-branch",
      newBranch: "feature/x",
    });
  });

  it("parses git push destinations", () => {
    expect(analyzePush(["origin", "main"])).toEqual({
      pushesAllBranches: false,
      targets: ["main"],
      usesCurrentBranch: false,
    });
    expect(analyzePush(["origin", "agent/20261226-120000-abcd"])).toEqual({
      pushesAllBranches: false,
      targets: ["agent/20261226-120000-abcd"],
      usesCurrentBranch: false,
    });
    expect(analyzePush(["origin", "HEAD:main"]).targets).toEqual(["main"]);
    expect(analyzePush([]).usesCurrentBranch).toBe(true);
    expect(analyzePush(["--all"]).pushesAllBranches).toBe(true);
  });

  it("matches protected ref patterns", () => {
    const patterns = ["main", "master", "release/*"];
    expect(refMatchesProtected("main", patterns)).toBe(true);
    expect(refMatchesProtected("refs/heads/main", patterns)).toBe(true);
    expect(refMatchesProtected("release/1.2", patterns)).toBe(true);
    expect(refMatchesProtected("agent/xyz", patterns)).toBe(false);
    expect(refMatchesProtected("release/1.2/hotfix", patterns)).toBe(false);
  });

  it("collects quoted git invocations", () => {
    const found = collectGitInvocations('git checkout "main" && git push origin agent/xyz');
    expect(found.map((g) => g.sub)).toEqual(["checkout", "push"]);
    expect(found[0]?.rest).toEqual(["main"]);
  });

  it("records -C, --git-dir, --work-tree, and GIT_DIR targeting", () => {
    expect(collectGitInvocations("git -C /primary add tracked.txt")[0]?.targeting.cwdOverrides).toEqual(["/primary"]);
    expect(collectGitInvocations("git --git-dir=/primary/.git --work-tree=/primary commit -m x")[0]?.targeting).toEqual(
      expect.objectContaining({ gitDir: "/primary/.git", workTree: "/primary" })
    );
    expect(collectGitInvocations("GIT_DIR=/primary/.git GIT_WORK_TREE=/primary git commit -m x")[0]?.targeting).toEqual(
      expect.objectContaining({ envGitDir: "/primary/.git", envWorkTree: "/primary" })
    );
  });

  it("records sequential -C overrides instead of keeping only the last one", () => {
    expect(collectGitInvocations("git -C /tmp -C repo add tracked.txt")[0]?.targeting.cwdOverrides).toEqual([
      "/tmp",
      "repo",
    ]);
  });

  it("parses git -c core.worktree as a work-tree override", () => {
    expect(collectGitInvocations("git -c core.worktree=/primary add tracked.txt")[0]?.targeting.workTree).toBe(
      "/primary"
    );
    expect(collectGitInvocations("git -c=core.worktree=/other commit -m x")[0]?.targeting.workTree).toBe("/other");
    expect(collectGitInvocations("git -ccore.worktree=/nested status")[0]?.targeting.workTree).toBe("/nested");
  });
});

describe("resolveGitInvocationRepo sequential -C", () => {
  it("applies -C directories in order", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "git-seq-c-")));
    const nested = join(root, "repo");
    mkdirSync(nested);
    spawnSync("git", ["init"], { cwd: nested });
    spawnSync("git", ["config", "user.email", "seq@example.com"], { cwd: nested });
    spawnSync("git", ["config", "user.name", "Seq"], { cwd: nested });
    writeFileSync(join(nested, "tracked.txt"), "v1\n");
    spawnSync("git", ["add", "tracked.txt"], { cwd: nested });
    spawnSync("git", ["commit", "-m", "init"], { cwd: nested });
    try {
      const targeting = collectGitInvocations(`git -C ${root} -C repo rev-parse HEAD`)[0]?.targeting ?? {};
      const resolved = resolveGitInvocationRepo(root, targeting);
      expect(resolved?.workTree).toBe(nested);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves the repo with a scrubbed env even when host GIT_DIR is set", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "git-scrub-")));
    spawnSync("git", ["init"], { cwd: root });
    spawnSync("git", ["config", "user.email", "scrub@example.com"], { cwd: root });
    spawnSync("git", ["config", "user.name", "Scrub"], { cwd: root });
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    spawnSync("git", ["add", "tracked.txt"], { cwd: root });
    spawnSync("git", ["commit", "-m", "init"], { cwd: root });
    const originalGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, "missing-git-dir");
    setActiveRunChildEnv({ PATH: process.env.PATH, HOME: process.env.HOME });
    try {
      const resolved = resolveGitInvocationRepo(root, {});
      expect(resolved?.workTree).toBe(root);
    } finally {
      setActiveRunChildEnv(undefined);
      if (originalGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = originalGitDir;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
