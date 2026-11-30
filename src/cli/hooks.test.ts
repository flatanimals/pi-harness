import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { installPreCommitHook, uninstallPreCommitHook, HOOK_BEGIN, resolveHooksDir } from "./hooks.js";

describe("pre-commit hook installer", () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `pi-hooks-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    spawnSync("git", ["init"], { cwd: dir, encoding: "utf-8" });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("installs a new pre-commit hook", () => {
    const result = installPreCommitHook(dir);
    expect(result.installed).toBe(true);
    expect(existsSync(result.path)).toBe(true);
    const content = readFileSync(result.path, "utf-8");
    expect(content).toContain(HOOK_BEGIN);
    expect(content).toContain("pi-harness scan --staged");
  });

  it("is idempotent", () => {
    installPreCommitHook(dir);
    const second = installPreCommitHook(dir);
    expect(second.skipped).toBe(true);
    expect(second.installed).toBe(false);
  });

  it("chains an existing hook", () => {
    const hooksDir = resolveHooksDir(dir);
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "pre-commit");
    writeFileSync(hookPath, "#!/bin/sh\necho existing\n", { mode: 0o755 });
    chmodSync(hookPath, 0o755);

    const result = installPreCommitHook(dir);
    expect(result.chained).toBe(true);
    const content = readFileSync(hookPath, "utf-8");
    expect(content).toContain("echo existing");
    expect(content).toContain(HOOK_BEGIN);
  });

  it("respects core.hooksPath", () => {
    const custom = join(dir, "custom-hooks");
    mkdirSync(custom, { recursive: true });
    spawnSync("git", ["config", "core.hooksPath", "custom-hooks"], { cwd: dir });
    const result = installPreCommitHook(dir);
    expect(result.path).toContain("custom-hooks");
    expect(existsSync(join(custom, "pre-commit"))).toBe(true);
  });

  it("uninstall removes only the pi-harness block", () => {
    const hooksDir = resolveHooksDir(dir);
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\necho keep\n", { mode: 0o755 });
    installPreCommitHook(dir);
    uninstallPreCommitHook(dir);
    const content = readFileSync(join(hooksDir, "pre-commit"), "utf-8");
    expect(content).toContain("echo keep");
    expect(content).not.toContain(HOOK_BEGIN);
  });
});
