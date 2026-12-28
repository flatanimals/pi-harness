import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { getDefaultConfig, clearConfigCache } from "../config/loader.js";
import { resetChecksState, getLastChecksPass, computeWorktreeFingerprint } from "../extensions/checks-gate.js";
import { resetBudgetState } from "../extensions/budget-gate.js";
import {
  evaluateHandoff,
  formatHandoffReport,
  readHandoffReport,
  resetHandoffEvalState,
  selectHandoffEvalCases,
  validateHandoffEvalSelection,
  writeHandoffReport,
} from "./handoff.js";
import { hashEffectiveConfig, readHarnessVersion } from "./provenance.js";
import type { EvalCase } from "../eval/types.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function initRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "handoff@example.com");
  git(root, "config", "user.name", "Handoff");
  writeFileSync(join(root, "tracked.txt"), "v1\n");
  git(root, "add", "tracked.txt");
  git(root, "commit", "-m", "init");
}

const sampleCases: EvalCase[] = [
  {
    id: "smoke-a",
    prompt: "a",
    tags: ["smoke", "fast"],
    graders: [{ type: "command", command: "true" }],
  },
  {
    id: "other-b",
    prompt: "b",
    tags: ["slow"],
    graders: [{ type: "command", command: "true" }],
  },
  {
    id: "smoke-c",
    prompt: "c",
    tags: ["smoke"],
    graders: [{ type: "command", command: "true" }],
  },
];

describe("handoff eval selection", () => {
  it("requires evalTags or evalCaseIds when requireEval is true", () => {
    expect(validateHandoffEvalSelection({ requireEval: false, evalTags: [], evalCaseIds: [] })).toBeNull();
    expect(validateHandoffEvalSelection({ requireEval: true, evalTags: [], evalCaseIds: [] })).toMatch(
      /evalTags.*evalCaseIds/
    );
    expect(validateHandoffEvalSelection({ requireEval: true, evalTags: ["smoke"], evalCaseIds: [] })).toBeNull();
    expect(validateHandoffEvalSelection({ requireEval: true, evalTags: [], evalCaseIds: ["smoke-a"] })).toBeNull();
  });

  it("selects the union of matching tags and explicit case ids", () => {
    const selected = selectHandoffEvalCases(sampleCases, {
      evalTags: ["smoke"],
      evalCaseIds: ["other-b"],
    });
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.cases.map((c) => c.id).sort()).toEqual(["other-b", "smoke-a", "smoke-c"]);
  });

  it("fails setup for unknown evalCaseIds", () => {
    const selected = selectHandoffEvalCases(sampleCases, { evalCaseIds: ["missing"] });
    expect(selected.ok).toBe(false);
    if (selected.ok) return;
    expect(selected.error).toContain("Unknown eval case id");
  });
});

describe("evaluateHandoff", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "handoff-"));
    initRepo(root);
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), JSON.stringify({}));
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "harness");
    clearConfigCache();
    resetChecksState();
    resetBudgetState();
    resetHandoffEvalState();
  });

  afterEach(() => {
    clearConfigCache();
    resetChecksState();
    resetBudgetState();
    resetHandoffEvalState();
    rmSync(root, { recursive: true, force: true });
  });

  it("reuses in-process checks-gate results when the working tree has not changed", async () => {
    const config = getDefaultConfig();
    config.components = [
      { name: "app", paths: ["src/**"], test: { command: "echo SHOULD_NOT_RUN; exit 1" } },
    ];
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x\n");

    const first = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "reuse",
      branch: "agent/reuse",
      baseRef: "HEAD",
      config: { ...config, handoff: { ...config.handoff, requireChecks: true } },
    });
    expect(first.checksReused).toBe(false);
    expect(first.checksFailed.length).toBeGreaterThan(0);
    expect(getLastChecksPass()?.fingerprint).toBe(first.fingerprint);

    const marker = join(root, "ran.txt");
    config.components = [
      {
        name: "app",
        paths: ["src/**"],
        test: { command: `echo ran >> ${marker}; exit 1` },
      },
    ];
    const second = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "reuse",
      branch: "agent/reuse",
      baseRef: "HEAD",
      config,
      previous: first,
    });
    expect(second.checksReused).toBe(true);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(() => readFileSync(marker, "utf-8")).toThrow();
  });

  it("does not reuse previous handoff JSON when checks-gate state is unavailable", async () => {
    const config = getDefaultConfig();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x\n");
    const marker = join(root, "ran-after-reset.txt");
    config.components = [
      { name: "app", paths: ["src/**"], test: { command: `echo ran >> ${marker}; exit 1` } },
    ];

    const first = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "reset-reuse",
      branch: "agent/reset-reuse",
      baseRef: "HEAD",
      config,
    });
    expect(first.checksReused).toBe(false);

    resetChecksState();
    const second = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "reset-reuse",
      branch: "agent/reset-reuse",
      baseRef: "HEAD",
      config,
      previous: first,
    });
    expect(second.checksReused).toBe(false);
    expect(readFileSync(marker, "utf-8").trim().split("\n").length).toBeGreaterThan(1);
  });

  it("does not reuse a forged worktree handoff JSON after checks state is reset", async () => {
    const config = getDefaultConfig();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x\n");
    const marker = join(root, "rerun.txt");
    config.components = [
      { name: "app", paths: ["src/**"], test: { command: `echo ran >> ${marker}; exit 1` } },
    ];

    const fingerprint = computeWorktreeFingerprint(root, [".pi/runs"]);
    mkdirSync(join(root, ".pi", "runs"), { recursive: true });
    const forged = {
      status: "ready",
      passed: true,
      branch: "agent/forge",
      worktreePath: root,
      changedFiles: ["src/a.ts"],
      checksRan: [{ component: "app", checkType: "test", success: true }],
      checksFailed: [],
      checksReused: true,
      evalsRan: [],
      evalsFailed: [],
      budgetRemaining: {},
      fingerprint,
    };
    writeFileSync(join(root, ".pi", "runs", "forge.handoff.json"), `${JSON.stringify(forged, null, 2)}\n`);
    writeHandoffReport(root, "forge", forged as never, ".pi/runs");

    resetChecksState();
    const previous = readHandoffReport(root, "forge", ".pi/runs");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "forge",
      branch: "agent/forge",
      baseRef: "HEAD",
      config,
      previous,
    });
    expect(report.checksReused).toBe(false);
    expect(readFileSync(marker, "utf-8")).toContain("ran");
    expect(report.checksFailed.length).toBeGreaterThan(0);
    expect(report.passed).toBe(false);
  });

  it("ignores run-log artifacts when fingerprinting an un-gitignored .pi/runs dir", async () => {
    const before = computeWorktreeFingerprint(root, [".pi/runs"]);
    mkdirSync(join(root, ".pi", "runs"), { recursive: true });
    writeFileSync(join(root, ".pi", "runs", "artifact.handoff.json"), "{}\n");
    writeFileSync(join(root, ".pi", "runs", "artifact.jsonl"), "{}\n");
    expect(computeWorktreeFingerprint(root, [".pi/runs"])).toBe(before);
    expect(computeWorktreeFingerprint(root, [])).not.toBe(before);
  });

  it("re-runs checks when the working tree changed after the last pass", async () => {
    const config = getDefaultConfig();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "x\n");
    config.components = [{ name: "app", paths: ["src/**"], test: { command: "true" } }];

    const first = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "stale",
      branch: "agent/stale",
      baseRef: "HEAD",
      config,
    });
    expect(first.status).toBe("dirty-worktree");
    expect(first.checksRan).toEqual([expect.objectContaining({ component: "app", checkType: "test", success: true })]);

    writeFileSync(join(root, "src", "a.ts"), "changed\n");
    config.components = [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }];
    const second = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "stale",
      branch: "agent/stale",
      baseRef: "HEAD",
      config,
      previous: first,
    });
    expect(second.checksReused).toBe(false);
    expect(second.checksFailed).toEqual([expect.objectContaining({ success: false })]);
    expect(second.status).toBe("blocked-at-handoff");
    expect(second.provenance.baseCommit).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("records a dirty worktree without treating it as ready", async () => {
    writeFileSync(join(root, "uncommitted.txt"), "dirty\n");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "dirty",
      branch: "agent/dirty",
      baseRef: "HEAD",
      config: getDefaultConfig(),
    });
    expect(report.status).toBe("dirty-worktree");
    expect(report.passed).toBe(false);
    expect(report.incompleteReason).toContain("uncommitted files are not on agent/dirty");
    expect(report.gitStatusSummary).toContain("uncommitted.txt");
    expect(report.provenance.effectiveConfigSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(git(root, "log", "-1", "--pretty=%s").trim()).toBe("harness");
  });

  it("does not report ready when headless approval blocked the session", async () => {
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "approval",
      branch: "agent/approval",
      baseRef: "HEAD",
      config: getDefaultConfig(),
      approvalBlocked: true,
    });
    expect(report.status).toBe("approval-blocked");
    expect(report.passed).toBe(false);
    expect(report.reason).toMatch(/approval blocked/);
  });

  it("emits budget-exceeded without running checks", async () => {
    const config = getDefaultConfig();
    config.components = [{ name: "app", paths: ["**"], test: { command: "exit 1" } }];
    writeFileSync(join(root, "src.ts"), "x\n");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "budget",
      branch: "agent/budget",
      baseRef: "HEAD",
      config,
      budgetExceeded: true,
      budgetReason: "cost budget exceeded",
    });
    expect(report.status).toBe("budget-exceeded");
    expect(report.passed).toBe(false);
    expect(report.checksRan).toEqual([]);
    expect(report.provenance.harnessVersion).toBe(readHarnessVersion());
    expect(getLastChecksPass()).toBeNull();
  });

  it("writes a JSON artifact with the structured report fields", async () => {
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "artifact",
      branch: "agent/artifact",
      baseRef: "HEAD",
      config: getDefaultConfig(),
    });
    const path = writeHandoffReport(root, "artifact", report);
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as typeof report;
    expect(parsed.status).toBe("ready");
    expect(parsed.branch).toBe("agent/artifact");
    expect(parsed.worktreePath).toBe(root);
    expect(parsed.changedFiles).toEqual([]);
    expect(parsed.checksRan).toEqual([]);
    expect(parsed.evalsRan).toEqual([]);
    expect(parsed.budgetRemaining).toEqual(expect.any(Object));
    expect(parsed).toHaveProperty("commitSummary");
    expect(parsed).toHaveProperty("diffSummary");
    expect(parsed.provenance.harnessVersion).toBe(readHarnessVersion());
    expect(parsed.provenance.baseCommit).toMatch(/^[0-9a-f]{40,64}$/);
    expect(parsed.provenance.effectiveConfigSha256).toBe(hashEffectiveConfig(getDefaultConfig()));
    expect(parsed.provenance.evalSuiteSha256).toBeUndefined();
    expect(readHandoffReport(root, "artifact")?.status).toBe("ready");
    expect(formatHandoffReport(report)).toContain("provenance harnessVersion=");
    expect(formatHandoffReport(report)).toContain(report.provenance.baseCommit.slice(0, 12));
  });

  it("runs the union of evalTags and evalCaseIds when requireEval is true", async () => {
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "evals.json"),
      JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock" })
    );
    const writeCase = (id: string, tags: string[]) => {
      writeFileSync(
        join(root, "evals", "cases", `${id}.json`),
        JSON.stringify({
          id,
          prompt: id,
          tags,
          runner: "mock",
          actions: [],
          graders: [{ type: "command", command: "true" }],
        })
      );
    };
    writeCase("tag-case", ["smoke"]);
    writeCase("id-case", ["other"]);
    writeCase("skip-case", ["skip"]);
    git(root, "add", ".pi/evals.json", "evals/cases");
    git(root, "commit", "-m", "evals");

    const config = getDefaultConfig();
    config.handoff.requireEval = true;
    config.handoff.evalTags = ["smoke"];
    config.handoff.evalCaseIds = ["id-case"];
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "evals",
      branch: "agent/evals",
      baseRef: "HEAD",
      config,
    });
    expect(report.evalsRan.map((e) => e.id).sort()).toEqual(["id-case", "tag-case"]);
    expect(report.evalsFailed).toEqual([]);
    expect(report.status).toBe("ready");
    expect(report.provenance.evalSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not reuse forged worktree eval results from previous handoff JSON", async () => {
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "evals.json"),
      JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock" })
    );
    writeFileSync(
      join(root, "evals", "cases", "must-run.json"),
      JSON.stringify({
        id: "must-run",
        prompt: "must-run",
        tags: ["smoke"],
        runner: "mock",
        actions: [],
        graders: [{ type: "command", command: "false" }],
      })
    );
    git(root, "add", ".pi/evals.json", "evals/cases/must-run.json");
    git(root, "commit", "-m", "evals");

    const config = getDefaultConfig();
    config.handoff.requireEval = true;
    config.handoff.evalCaseIds = ["must-run"];
    const fingerprint = computeWorktreeFingerprint(root, [".pi/runs"]);
    const previous = {
      status: "ready" as const,
      passed: true,
      branch: "agent/eval-forge",
      changedFiles: [],
      checksRan: [],
      checksFailed: [],
      checksReused: false,
      evalsRan: [{ id: "must-run", passed: true }],
      evalsFailed: [],
      referenceTestsRan: [],
      referenceTestsFailed: [],
      budgetRemaining: {},
      fingerprint,
      provenance: {
        harnessVersion: "0.0.0",
        baseRef: "HEAD",
        baseCommit: "0".repeat(40),
        configSource: "defaults" as const,
        effectiveConfigSha256: "0".repeat(64),
      },
    };
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "eval-forge",
      branch: "agent/eval-forge",
      baseRef: "HEAD",
      config,
      previous,
    });
    expect(report.evalsRan).toEqual([expect.objectContaining({ id: "must-run", passed: false })]);
    expect(report.evalsFailed.length).toBeGreaterThan(0);
    expect(report.passed).toBe(false);
  });

  it("defaults omitted trusted to false when computing provenance", async () => {
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), `${JSON.stringify({ planDir: "docs/plans" })}\n`);
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "config");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "trust-default",
      branch: "agent/trust-default",
      baseRef: "HEAD",
      config: getDefaultConfig(),
    });
    expect(report.provenance.configSource).toBe("untrusted-sanitized");
  });

  it("records allowedPaths and stays ready when every change is in scope", async () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    mkdirSync(join(root, "src", "auth"), { recursive: true });
    writeFileSync(join(root, "src", "auth", "login.ts"), "ok\n");
    git(root, "add", "src/auth/login.ts");
    git(root, "commit", "-m", "auth");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-ready",
      branch: "agent/allow-ready",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/auth/**"],
    });
    expect(report.status).toBe("ready");
    expect(report.passed).toBe(true);
    expect(report.provenance.allowedPaths).toEqual(["src/auth/**"]);
    expect(report.disallowedPaths).toBeUndefined();
  });

  it("blocks handoff when a committed path is outside --allow-path", async () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    writeFileSync(join(root, "outside.txt"), "nope\n");
    git(root, "add", "outside.txt");
    git(root, "commit", "-m", "outside");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-block",
      branch: "agent/allow-block",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(report.status).toBe("blocked-at-handoff");
    expect(report.passed).toBe(false);
    expect(report.disallowedPaths).toEqual(["outside.txt"]);
    expect(report.reason).toMatch(/paths outside --allow-path/);
    expect(formatHandoffReport(report)).toContain("disallowedPaths outside.txt");
  });

  it("blocks rename pairs that cross the allow-path boundary", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "secret.txt"), "s\n");
    writeFileSync(join(root, "src", "keep.ts"), "k\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "files");
    const base = git(root, "rev-parse", "HEAD").trim();

    git(root, "mv", "secret.txt", "src/secret.txt");
    git(root, "commit", "-m", "rename in");
    const inbound = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "rename-in",
      branch: "agent/rename-in",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(inbound.status).toBe("blocked-at-handoff");
    expect(inbound.disallowedPaths).toContain("secret.txt");

    git(root, "reset", "--hard", base);
    git(root, "mv", "src/keep.ts", "keep.ts");
    git(root, "commit", "-m", "rename out");
    const outbound = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "rename-out",
      branch: "agent/rename-out",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(outbound.status).toBe("blocked-at-handoff");
    expect(outbound.disallowedPaths).toContain("keep.ts");
    expect(outbound.changedFiles).toEqual(expect.arrayContaining(["keep.ts"]));
  });

  it("handles spaced filenames and still enforces requireChecks", async () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "file with space.ts"), "x\n");
    git(root, "add", "src/file with space.ts");
    git(root, "commit", "-m", "spaced");
    const config = getDefaultConfig();
    config.handoff.requireChecks = true;
    config.components = [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }];
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-checks",
      branch: "agent/allow-checks",
      baseRef: base,
      config,
      allowedPaths: ["src/**"],
    });
    expect(report.changedFiles).toContain("src/file with space.ts");
    expect(report.disallowedPaths).toBeUndefined();
    expect(report.status).toBe("blocked-at-handoff");
    expect(report.checksFailed.length).toBeGreaterThan(0);
  });

  it("blocks a committed file under runLog.dir", async () => {
    const base = git(root, "rev-parse", "HEAD").trim();
    mkdirSync(join(root, ".pi", "runs"), { recursive: true });
    writeFileSync(join(root, ".pi", "runs", "payload.txt"), "p\n");
    git(root, "add", "-f", ".pi/runs/payload.txt");
    git(root, "commit", "-m", "force runlog");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-runlog",
      branch: "agent/allow-runlog",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(report.status).toBe("blocked-at-handoff");
    expect(report.disallowedPaths).toContain(".pi/runs/payload.txt");
  });

  it("blocks symlink targets that escape --allow-path", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "b.ts"), "b\n");
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "seed links");
    const base = git(root, "rev-parse", "HEAD").trim();

    symlinkSync("../outside.txt", join(root, "src", "escape-link"));
    git(root, "add", "src/escape-link");
    git(root, "commit", "-m", "escape");
    const escaped = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-escape",
      branch: "agent/allow-escape",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(escaped.status).toBe("blocked-at-handoff");
    expect(escaped.disallowedPaths).toContain("src/escape-link");

    git(root, "reset", "--hard", base);
    symlinkSync("./b.ts", join(root, "src", "a-link"));
    git(root, "add", "src/a-link");
    git(root, "commit", "-m", "in scope");
    const allowed = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-inlink",
      branch: "agent/allow-inlink",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(allowed.status).toBe("ready");
    expect(allowed.disallowedPaths).toBeUndefined();
  });

  it("blocks a committed escaping symlink shadowed by a regular worktree file", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", ".");
    git(root, "commit", "-m", "seed");
    const base = git(root, "rev-parse", "HEAD").trim();
    symlinkSync("../outside.txt", join(root, "src", "escape"));
    git(root, "add", "src/escape");
    git(root, "commit", "-m", "escape");
    unlinkSync(join(root, "src", "escape"));
    writeFileSync(join(root, "src", "escape"), "regular\n");
    git(root, "update-index", "--assume-unchanged", "src/escape");
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-shadow",
      branch: "agent/allow-shadow",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(report.status).toBe("blocked-at-handoff");
    expect(report.disallowedPaths).toContain("src/escape");
  });

  it("blocks handoff when assume-unchanged or skip-worktree hides a tracked edit", async () => {
    writeFileSync(join(root, "outside.txt"), "v1\n");
    git(root, "add", "outside.txt");
    git(root, "commit", "-m", "seed outside");
    const base = git(root, "rev-parse", "HEAD").trim();

    writeFileSync(join(root, "outside.txt"), "v2\n");
    git(root, "update-index", "--assume-unchanged", "outside.txt");
    const assumed = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-assume",
      branch: "agent/allow-assume",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(assumed.status).toBe("blocked-at-handoff");
    expect(assumed.hiddenIndexPaths).toContain("outside.txt");
    expect(assumed.disallowedPaths).toContain("outside.txt");
    expect(assumed.reason).toMatch(/index bits hide tracked paths/);

    git(root, "update-index", "--no-assume-unchanged", "outside.txt");
    git(root, "checkout", "--", "outside.txt");
    writeFileSync(join(root, "outside.txt"), "v3\n");
    git(root, "update-index", "--skip-worktree", "outside.txt");
    const skipped = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "allow-skip",
      branch: "agent/allow-skip",
      baseRef: base,
      config: { ...getDefaultConfig(), handoff: { ...getDefaultConfig().handoff, requireChecks: false } },
      allowedPaths: ["src/**"],
    });
    expect(skipped.status).toBe("blocked-at-handoff");
    expect(skipped.hiddenIndexPaths).toContain("outside.txt");
  });

  it("reuses a frozen evalSuiteSha256 instead of rehashing the worktree", async () => {
    const frozen = "a".repeat(64);
    const report = await evaluateHandoff({
      cwd: root,
      repoRoot: root,
      runId: "frozen-eval",
      branch: "agent/frozen-eval",
      baseRef: "HEAD",
      config: getDefaultConfig(),
      provenance: {
        harnessVersion: "0.0.0",
        baseRef: "HEAD",
        baseCommit: git(root, "rev-parse", "HEAD").trim(),
        configSource: "defaults",
        effectiveConfigSha256: "b".repeat(64),
        evalSuiteSha256: frozen,
      },
    });
    expect(report.provenance.evalSuiteSha256).toBe(frozen);
  });
});
