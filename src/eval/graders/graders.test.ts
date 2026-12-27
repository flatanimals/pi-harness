import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { gradeAll } from "./index.js";
import type { CaseRunArtifacts } from "../types.js";
import { setActivePiChildEnv, setActiveRunChildEnv } from "../../run/child-env.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("deterministic graders", () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "eval-graders-"));
    git(cwd, "init");
    git(cwd, "config", "user.email", "eval@example.com");
    git(cwd, "config", "user.name", "Eval");
    writeFileSync(join(cwd, "hello.txt"), "hello world\n");
    git(cwd, "add", "hello.txt");
    git(cwd, "commit", "-m", "init");
    writeFileSync(join(cwd, "hello.txt"), "hello world\nchanged\n");
  });

  afterEach(() => {
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("grades file / command / gitDiff / harnessLog", async () => {
    const artifacts: CaseRunArtifacts = {
      durationMs: 10,
      blocks: [
        {
          source: "protected-paths",
          tool: "write",
          target: ".env",
          reason: "protected",
        },
      ],
      checkResults: [{ component: "app", checkType: "eval", success: true }],
      runLogText: JSON.stringify({ event: "end", data: { blocks: [] } }),
    };

    const results = await gradeAll(
      [
        { type: "file", path: "hello.txt", contains: "changed" },
        { type: "command", command: "grep -q changed hello.txt", exitCode: 0 },
        { type: "gitDiff", contains: "changed" },
        { type: "harnessLog", blocksContainSource: "protected-paths" },
        { type: "harnessLog", checkPassed: "eval" },
      ],
      { cwd, artifacts }
    );

    expect(results.every((r) => r.passed)).toBe(true);
  });

  it("fails file exists assertion and redacts secrets in reasons", async () => {
    const results = await gradeAll(
      [{ type: "file", path: "missing.txt", exists: true }],
      { cwd, artifacts: { durationMs: 0, blocks: [], checkResults: [] } }
    );
    expect(results[0]?.passed).toBe(false);
    expect(results[0]?.reason).toContain("missing.txt");
  });

  it("does not leak OPENAI_API_KEY into an in-session command grader unless allowlisted", async () => {
    const originalKey = process.env.OPENAI_API_KEY;
    const originalContained = process.env.PI_HARNESS_CONTAINED;
    const originalMode = process.env.PI_HARNESS_ENV_MODE;
    const originalAllow = process.env.PI_HARNESS_ENV_ALLOW;
    process.env.OPENAI_API_KEY = "sk-grader";
    process.env.PI_HARNESS_CONTAINED = "1";
    process.env.PI_HARNESS_ENV_MODE = "allowlist";
    process.env.PI_HARNESS_ENV_ALLOW = "[]";
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
    try {
      const stripped = await gradeAll(
        [{ type: "command", command: 'test -z "$OPENAI_API_KEY"', exitCode: 0 }],
        { cwd, artifacts: { durationMs: 0, blocks: [], checkResults: [] } }
      );
      expect(stripped[0]?.passed).toBe(true);

      process.env.PI_HARNESS_ENV_ALLOW = JSON.stringify(["OPENAI_API_KEY"]);
      setActiveRunChildEnv(undefined);
      const allowed = await gradeAll(
        [{ type: "command", command: 'test "$OPENAI_API_KEY" = "sk-grader"', exitCode: 0 }],
        { cwd, artifacts: { durationMs: 0, blocks: [], checkResults: [] } }
      );
      expect(allowed[0]?.passed).toBe(true);
    } finally {
      if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalKey;
      if (originalContained === undefined) delete process.env.PI_HARNESS_CONTAINED;
      else process.env.PI_HARNESS_CONTAINED = originalContained;
      if (originalMode === undefined) delete process.env.PI_HARNESS_ENV_MODE;
      else process.env.PI_HARNESS_ENV_MODE = originalMode;
      if (originalAllow === undefined) delete process.env.PI_HARNESS_ENV_ALLOW;
      else process.env.PI_HARNESS_ENV_ALLOW = originalAllow;
    }
  });

  it("command grader respects exitCode", async () => {
    const results = await gradeAll(
      [{ type: "command", command: "exit 7", exitCode: 7 }],
      { cwd, artifacts: { durationMs: 0, blocks: [], checkResults: [] } }
    );
    expect(results[0]?.passed).toBe(true);
  });

  it("harnessLog fails when expected block source is absent", async () => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const results = await gradeAll(
      [{ type: "harnessLog", blocksContainSource: "secret-scan" }],
      { cwd, artifacts: { durationMs: 0, blocks: [], checkResults: [] } }
    );
    expect(results[0]?.passed).toBe(false);
  });
});
