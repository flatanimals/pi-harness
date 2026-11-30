import { describe, it, expect } from "vitest";
import { analyzeGitOps, splitShellSegments } from "./git-ops.js";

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
    expect(splitShellSegments('git add . && git commit -m "x"').length).toBe(2);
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
