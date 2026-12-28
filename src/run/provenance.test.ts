import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { getDefaultConfig } from "../config/loader.js";
import {
  canonicalJson,
  computeHandoffProvenance,
  hashEffectiveConfig,
  hashEvalSuite,
  readHarnessVersion,
} from "./provenance.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

describe("canonical config hashing", () => {
  it("is independent of key insertion order", () => {
    const a = { z: 1, a: { d: 2, b: 3 }, list: [{ y: 1, x: 2 }] };
    const b = { list: [{ x: 2, y: 1 }], a: { b: 3, d: 2 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(hashEffectiveConfig(a)).toBe(hashEffectiveConfig(b));
    expect(hashEffectiveConfig(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the effective config changes", () => {
    const left = getDefaultConfig();
    const right = getDefaultConfig();
    right.approval.mode = "contained";
    expect(hashEffectiveConfig(left)).not.toBe(hashEffectiveConfig(right));
  });
});

describe("computeHandoffProvenance", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "prov-"));
    git(root, "init");
    git(root, "config", "user.email", "prov@example.com");
    git(root, "config", "user.name", "Prov");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("records package version, base ref, and resolved commit", () => {
    const commit = git(root, "rev-parse", "HEAD").trim();
    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(provenance.harnessVersion).toBe(readHarnessVersion());
    expect(provenance.harnessVersion).not.toBe("unknown");
    expect(provenance.baseRef).toBe("HEAD");
    expect(provenance.baseCommit).toBe(commit);
    expect(provenance.configSource).toBe("defaults");
    expect(provenance.configBlobSha).toBeUndefined();
    expect(provenance.evalSuiteSha256).toBeUndefined();
    expect(provenance.referenceSuiteSha256).toBeUndefined();
    expect(provenance.effectiveConfigSha256).toBe(hashEffectiveConfig(getDefaultConfig()));
  });

  it("includes the git blob SHA when the repo config is tracked at baseCommit", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "docs/plans" })}\n`);
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "config");
    const commit = git(root, "rev-parse", "HEAD").trim();
    const blob = git(root, "rev-parse", `${commit}:.pi/harness.json`).trim();

    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "main",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(provenance.configSource).toBe("trusted-repo");
    expect(provenance.configBlobSha).toBe(blob);
  });

  it("omits configBlobSha when the config file is untracked", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), "{}\n");
    const commit = git(root, "rev-parse", "HEAD").trim();
    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: false,
    });
    expect(provenance.configSource).toBe("defaults");
    expect(provenance.configBlobSha).toBeUndefined();
    expect(provenance.configDirty).toBe(true);
  });

  it("hashes the eval suite file only when evals ran", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "evals.json"), `${JSON.stringify({ casesDir: "evals/cases" })}\n`);
    const commit = git(root, "rev-parse", "HEAD").trim();
    const without = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(without.evalSuiteSha256).toBeUndefined();

    const withEvals = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
      evalsRan: true,
    });
    expect(withEvals.evalSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("includes loaded case files in the eval suite digest", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(join(root, ".pi", "evals.json"), `${JSON.stringify({ casesDir: "evals/cases" })}\n`);
    writeFileSync(join(root, "evals", "cases", "a.json"), `${JSON.stringify({ id: "a" })}\n`);
    const commit = git(root, "rev-parse", "HEAD").trim();
    const before = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
      evalsRan: true,
    });
    writeFileSync(join(root, "evals", "cases", "a.json"), `${JSON.stringify({ id: "changed" })}\n`);
    const after = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
      evalsRan: true,
    });
    expect(before.evalSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(after.evalSuiteSha256).not.toBe(before.evalSuiteSha256);
  });

  it("includes every hashed case file even when casesDir resolves outside repoRoot", () => {
    const outside = mkdtempSync(join(tmpdir(), "prov-cases-"));
    try {
      mkdirSync(join(root, ".pi"), { recursive: true });
      writeFileSync(join(outside, "escaped.json"), `${JSON.stringify({ id: "escaped" })}\n`);
      writeFileSync(join(root, ".pi", "evals.json"), `${JSON.stringify({ casesDir: outside })}\n`);
      const before = hashEvalSuite(root);
      writeFileSync(join(outside, "escaped.json"), `${JSON.stringify({ id: "tampered" })}\n`);
      const after = hashEvalSuite(root);
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect(after).not.toBe(before);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("resolves configBlobSha from the commit tree when an untracked .pi config shadows root harness.json", () => {
    writeFileSync(join(root, "harness.json"), `${JSON.stringify({ planDir: "docs/plans" })}\n`);
    git(root, "add", "harness.json");
    git(root, "commit", "-m", "root config");
    const commit = git(root, "rev-parse", "HEAD").trim();
    const blob = git(root, "rev-parse", `${commit}:harness.json`).trim();
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "shadow" })}\n`);

    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(provenance.configPath).toBe("harness.json");
    expect(provenance.configBlobSha).toBe(blob);
    expect(provenance.configDirty).toBe(true);
  });

  it("records configDirty when the working-tree config bytes differ from baseCommit", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "docs/plans" })}\n`);
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "config");
    const commit = git(root, "rev-parse", "HEAD").trim();
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "dirty" })}\n`);
    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(provenance.configDirty).toBe(true);
    expect(provenance.configPath).toBe(".pi/harness.json");
  });

  it("does not change configBlobSha when the worktree config is later edited", () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "docs/plans" })}\n`);
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "config");
    const commit = git(root, "rev-parse", "HEAD").trim();
    const before = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "tampered" })}\n`);
    const after = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
    });
    expect(after.configBlobSha).toBe(before.configBlobSha);
  });

  it("records frozen allowedPaths when supplied", () => {
    const commit = git(root, "rev-parse", "HEAD").trim();
    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
      allowedPaths: ["src/auth/**", "tests/auth/**"],
    });
    expect(provenance.allowedPaths).toEqual(["src/auth/**", "tests/auth/**"]);
  });

  it("records a frozen referenceSuiteSha256 when supplied", () => {
    const commit = git(root, "rev-parse", "HEAD").trim();
    const digest = "a".repeat(64);
    const provenance = computeHandoffProvenance({
      repoRoot: root,
      baseRef: "HEAD",
      baseCommit: commit,
      config: getDefaultConfig(),
      trusted: true,
      referenceSuiteSha256: digest,
    });
    expect(provenance.referenceSuiteSha256).toBe(digest);
  });
});
