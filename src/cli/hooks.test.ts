import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  installPreCommitHook,
  uninstallPreCommitHook,
  HOOK_BEGIN,
  HOOK_END,
  HOOK_SNIPPET,
  hookContainsInsecureNpxFallback,
  resolveHooksDir,
  hookCanRunPiHarness,
} from "./hooks.js";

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
    expect(content).toContain('scan --staged');
    expect(content).toContain("node_modules/.bin/pi-harness");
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

  it("hook text never calls bare npx pi-harness", () => {
    expect(hookContainsInsecureNpxFallback(HOOK_SNIPPET)).toBe(false);
    const result = installPreCommitHook(dir);
    const content = readFileSync(result.path, "utf-8");
    expect(hookContainsInsecureNpxFallback(content)).toBe(false);
    expect(content).toContain("node_modules/.bin/pi-harness");
    expect(content).toContain("PI_HARNESS_SKIP_SCAN");
    expect(content).toContain("npm install -g ./pi-harness");
    expect(content).toContain("git clone https://github.com/flatanimals/pi-harness.git");
    expect(content).not.toContain("not yet published");
    expect(content).not.toContain("npx @flatanimals/pi-harness");
  });

  it("upgrades an old insecure npx fallback in place", () => {
    const hooksDir = resolveHooksDir(dir);
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "pre-commit");
    writeFileSync(
      hookPath,
      `#!/bin/sh\n${HOOK_BEGIN}\nnpx --yes pi-harness scan --staged || exit $?\n${HOOK_END}\n`,
      { mode: 0o755 }
    );
    expect(hookContainsInsecureNpxFallback(readFileSync(hookPath, "utf-8"))).toBe(true);
    const result = installPreCommitHook(dir);
    expect(result.installed).toBe(true);
    const content = readFileSync(hookPath, "utf-8");
    expect(hookContainsInsecureNpxFallback(content)).toBe(false);
    expect(content).toContain("node_modules/.bin/pi-harness");
  });
});

describe("hookCanRunPiHarness", () => {
  let dir: string;
  let binDir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `pi-hooks-run-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    binDir = join(dir, "global-bin");
    mkdirSync(binDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is false with no local install and nothing on PATH", () => {
    expect(hookCanRunPiHarness(dir, binDir)).toBe(false);
  });

  it("is true with a project-local node_modules/.bin/pi-harness", () => {
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", ".bin", "pi-harness"), "");
    expect(hookCanRunPiHarness(dir, "")).toBe(true);
  });

  it("ignores the temporary npx install that is on PATH only while npx runs", () => {
    const npxBin = join(dir, ".npm", "_npx", "abc123", "node_modules", ".bin");
    mkdirSync(npxBin, { recursive: true });
    writeFileSync(join(npxBin, "pi-harness"), "");
    expect(hookCanRunPiHarness(dir, npxBin)).toBe(false);
  });

  it("is true with pi-harness on PATH", () => {
    writeFileSync(join(binDir, "pi-harness"), "");
    expect(hookCanRunPiHarness(dir, `/nonexistent:${binDir}`)).toBe(true);
  });
});
