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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache, getDefaultConfig, loadConfigFromRaw } from "../config/loader.js";
import { hashEffectiveConfig } from "../run/provenance.js";
import { parseRunArgs, runContained, RUN_EXIT } from "./run.js";
import { buildPiSessionArgs } from "../eval/pi-runner.js";
import { createContainedWorktree, pruneContainedWorktrees } from "../run/worktree.js";

const BIN = resolve(__dirname, "../../bin/pi-harness.mjs");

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

describe("parseRunArgs", () => {
  it("parses launcher flags", () => {
    const options = parseRunArgs([
      "--prompt",
      "do the thing",
      "--base-ref",
      "main",
      "--push-branch",
      "--max-cost",
      "2.5",
      "--max-turns",
      "9",
      "--max-wall-clock",
      "30s",
    ]);
    expect(options).toEqual(
      expect.objectContaining({
        prompt: "do the thing",
        baseRef: "main",
        pushBranch: true,
        maxCostUsd: 2.5,
        maxTurns: 9,
        maxWallClockMs: 30_000,
      })
    );
  });

  it("parses child env flags", () => {
    const options = parseRunArgs([
      "--prompt",
      "do the thing",
      "--env-mode",
      "inherit",
      "--allow-env",
      "DATABASE_URL",
      "--allow-env=MY_SERVICE_TOKEN",
    ]);
    expect(options.envMode).toBe("inherit");
    expect(options.allowEnv).toEqual(["DATABASE_URL", "MY_SERVICE_TOKEN"]);
  });

  it("parses prune", () => {
    expect(parseRunArgs(["prune"]).prune).toBe(true);
  });

  it("parses repeatable --allow-path flags", () => {
    const options = parseRunArgs([
      "--prompt",
      "do the thing",
      "--allow-path",
      "src/auth/**",
      "--allow-path=tests/auth/**",
    ]);
    expect(options.allowPath).toEqual(["src/auth/**", "tests/auth/**"]);
  });

  it("parses reference-test flags", () => {
    const options = parseRunArgs([
      "--prompt",
      "do the thing",
      "--reference-suite",
      "suite.json",
    ]);
    expect(options.referenceSuite).toMatch(/suite\.json$/);
    const inline = parseRunArgs([
      "--prompt",
      "do the thing",
      "--reference-dir",
      "suite",
      "--reference-command",
      "node test/ref.js",
      "--reference-timeout",
      "5000",
    ]);
    expect(inline.referenceDir).toMatch(/suite$/);
    expect(inline.referenceCommands).toEqual(["node test/ref.js"]);
    expect(inline.referenceTimeoutMs).toBe(5000);
    const suiteTimeout = parseRunArgs([
      "--prompt",
      "do the thing",
      "--reference-suite",
      "suite.json",
      "--reference-timeout",
      "4000",
    ]);
    expect(suiteTimeout.referenceSuite).toMatch(/suite\.json$/);
    expect(suiteTimeout.referenceTimeoutMs).toBe(4000);
  });

  it("rejects invalid --allow-env names", () => {
    expect(() => parseRunArgs(["--prompt", "x", "--allow-env", "NOT VALID"])).toThrow(
      /--allow-env name is invalid/
    );
    expect(() => parseRunArgs(["--prompt", "x", "--allow-env=__proto__"])).toThrow(
      /--allow-env name is invalid/
    );
  });
});

describe("pi-harness run", () => {
  let root: string;
  let logs: string[];
  let errors: string[];
  let agentDir: string;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-")));
    agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-agent-")));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [root]: true }, null, 2)}\n`);
    initRepo(root);
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), JSON.stringify({}));
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "harness");
    clearConfigCache();
    logs = [];
    errors = [];
  });

  afterEach(() => {
    pruneContainedWorktrees(root);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    clearConfigCache();
    rmSync(root, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  });

  const io = () => ({
    cwd: root,
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
    generateRunId: () => "testrunid",
    checkPiOnPath: () => true,
  });

  it("creates a named-branch worktree, logs the default budget, and keeps agent/<runId>", async () => {
    let seenCwd = "";
    let seenEnv: NodeJS.ProcessEnv = {};
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        seenCwd = session.cwd;
        seenEnv = session.env;
        expect(existsSync(session.cwd)).toBe(true);
        const branch = git(session.cwd, "rev-parse", "--abbrev-ref", "HEAD").trim();
        expect(branch).toBe("agent/testrunid");
        writeFileSync(join(session.cwd, "done.txt"), "ok\n");
        git(session.cwd, "add", "done.txt");
        git(session.cwd, "commit", "-m", "work");
        return { stdout: "", stderr: "", code: 0 };
      },
    });

    expect(code).toBe(RUN_EXIT.success);
    expect(seenCwd).not.toBe(root);
    expect(seenEnv.PI_HARNESS_CONTAINED).toBe("1");
    expect(seenEnv.PI_HARNESS_RUN_ID).toBe("testrunid");
    expect(seenEnv.PI_HARNESS_BRANCH).toBe("agent/testrunid");
    expect(seenEnv.PI_HARNESS_MAX_COST_USD).toBe("5");
    expect(seenEnv.PI_HARNESS_MAX_TURNS).toBe("50");
    expect(seenEnv.PI_HARNESS_MAX_WALL_CLOCK_MS).toBe("1800000");
    expect(seenEnv.PI_HARNESS_PUSH_BRANCH).toBe("0");
    expect(logs.some((l) => l.includes("budget maxCostUsd=5 maxTurns=50 maxWallClockMs=1800000"))).toBe(
      true
    );
    expect(existsSync(seenCwd)).toBe(false);
    expect(git(root, "branch", "--list", "agent/testrunid")).toContain("agent/testrunid");
    expect(git(root, "log", "-1", "--pretty=%s", "agent/testrunid").trim()).toBe("work");
  });

  it("lets CLI budget flags override harness.json", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({ budget: { maxCostUsd: 9, maxTurns: 40, maxWallClockMs: 9000 } })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "budget");
    clearConfigCache();
    let timeoutMs = 0;
    const code = await runContained(
      ["--prompt", "hello", "--max-cost", "1", "--max-turns", "3", "--max-wall-clock", "500"],
      {
        ...io(),
        runPi: async (session) => {
          timeoutMs = session.timeoutMs;
          expect(session.env.PI_HARNESS_MAX_COST_USD).toBe("1");
          expect(session.env.PI_HARNESS_MAX_TURNS).toBe("3");
          expect(session.env.PI_HARNESS_MAX_WALL_CLOCK_MS).toBe("500");
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );
    expect(code).toBe(RUN_EXIT.success);
    expect(timeoutMs).toBe(500);
    expect(logs.some((l) => l.includes("budget maxCostUsd=1 maxTurns=3 maxWallClockMs=500"))).toBe(true);
  });

  it("leaves a dirty worktree on disk and marks handoff incomplete", async () => {
    let worktreePath = "";
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        worktreePath = session.cwd;
        writeFileSync(join(session.cwd, "uncommitted.txt"), "dirty\n");
        return { stdout: "", stderr: "", code: 0 };
      },
    });

    expect(code).toBe(RUN_EXIT.dirtyWorktree);
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(join(worktreePath, "uncommitted.txt"))).toBe(true);
    expect(errors.some((l) => l.includes("handoff incomplete"))).toBe(true);
    expect(errors.some((l) => l.includes(worktreePath))).toBe(true);
    expect(errors.some((l) => l.includes("uncommitted.txt"))).toBe(true);
    expect(errors.some((l) => l.includes("pi-harness run prune"))).toBe(true);
    expect(git(root, "log", "-1", "--pretty=%s", "agent/testrunid").trim()).toBe("harness");
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      worktreePath: string;
    };
    expect(artifact.status).toBe("dirty-worktree");
    expect(artifact.worktreePath).toBe(worktreePath);
    expect(
      (
        JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
          provenance: { baseCommit: string };
        }
      ).provenance.baseCommit
    ).toMatch(/^[0-9a-f]{40,64}$/);
  });

  it("writes a ready handoff artifact and exits 0 on a clean pass", async () => {
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        writeFileSync(join(session.cwd, "done.txt"), "ok\n");
        git(session.cwd, "add", "done.txt");
        git(session.cwd, "commit", "-m", "work");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      passed: boolean;
      branch: string;
      changedFiles: string[];
      checksRan: unknown[];
      evalsRan: unknown[];
      budgetRemaining: unknown;
      commitSummary: string;
      diffSummary: string;
    };
    expect(artifact.status).toBe("ready");
    expect(artifact.passed).toBe(true);
    expect(artifact.branch).toBe("agent/testrunid");
    expect(artifact.changedFiles).toContain("done.txt");
    expect(artifact.checksRan).toEqual([]);
    expect(artifact.evalsRan).toEqual([]);
    expect(artifact.budgetRemaining).toEqual(expect.any(Object));
    expect(artifact.commitSummary).toContain("work");
    expect(artifact.diffSummary.length).toBeGreaterThan(0);
    const provenance = (
      JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
        provenance: {
          harnessVersion: string;
          baseRef: string;
          baseCommit: string;
          configSource: string;
          effectiveConfigSha256: string;
        };
      }
    ).provenance;
    expect(provenance.harnessVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(provenance.baseRef).toBe("HEAD");
    expect(provenance.baseCommit).toMatch(/^[0-9a-f]{40,64}$/);
    expect(provenance.configSource).toBe("trusted-repo");
    expect(provenance.effectiveConfigSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(logs.some((l) => l.includes("provenance harnessVersion="))).toBe(true);
  });

  it("loads committed baseCommit config when the primary harness.json is dirty or untracked", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        planDir: "docs/plans",
        components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }],
      })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "committed config");
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        planDir: "tampered",
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
      })
    );
    clearConfigCache();

    let worktreeConfig = "";
    const dirty = await runContained(["--prompt", "hello"], {
      ...io(),
      generateRunId: () => "dirtycfg",
      runPi: async (session) => {
        worktreeConfig = readFileSync(join(session.cwd, ".pi", "harness.json"), "utf-8");
        mkdirSync(join(session.cwd, "src"), { recursive: true });
        writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
        git(session.cwd, "add", "src/a.ts");
        git(session.cwd, "commit", "-m", "change");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(dirty).toBe(RUN_EXIT.success);
    expect(JSON.parse(worktreeConfig)).toEqual({
      planDir: "docs/plans",
      components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }],
    });
    const dirtyArtifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "dirtycfg.handoff.json"), "utf-8")) as {
      provenance: { configDirty?: boolean; configPath?: string; effectiveConfigSha256: string; configBlobSha?: string };
    };
    expect(dirtyArtifact.provenance.configDirty).toBe(true);
    expect(dirtyArtifact.provenance.configPath).toBe(".pi/harness.json");
    const committed = loadConfigFromRaw(
      JSON.stringify({
        planDir: "docs/plans",
        components: [{ name: "app", paths: ["src/**"], test: { command: "true" } }],
      }),
      "committed"
    );
    expect(committed.success).toBe(true);
    if (!committed.success) return;
    const governing = {
      ...committed.config,
      budget: {
        ...committed.config.budget,
        maxCostUsd: 5,
        maxTurns: 50,
        maxWallClockMs: 1_800_000,
      },
    };
    expect(dirtyArtifact.provenance.effectiveConfigSha256).toBe(hashEffectiveConfig(governing));

    git(root, "checkout", "--", ".pi/harness.json");
    git(root, "rm", "-f", ".pi/harness.json");
    git(root, "commit", "-m", "drop config");
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
      })
    );
    clearConfigCache();
    let untrackedWorktreeHasConfig = true;
    const untracked = await runContained(["--prompt", "hello"], {
      ...io(),
      generateRunId: () => "untrackedcfg",
      runPi: async (session) => {
        untrackedWorktreeHasConfig = existsSync(join(session.cwd, ".pi", "harness.json"));
        mkdirSync(join(session.cwd, "src"), { recursive: true });
        writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
        git(session.cwd, "add", "src/a.ts");
        git(session.cwd, "commit", "-m", "change");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(untracked).toBe(RUN_EXIT.success);
    expect(untrackedWorktreeHasConfig).toBe(false);
    const untrackedArtifact = JSON.parse(
      readFileSync(join(root, ".pi", "runs", "untrackedcfg.handoff.json"), "utf-8")
    ) as {
      provenance: { configDirty?: boolean; configSource: string; effectiveConfigSha256: string };
    };
    expect(untrackedArtifact.provenance.configDirty).toBe(true);
    expect(untrackedArtifact.provenance.configSource).toBe("defaults");
    const defaults = {
      ...getDefaultConfig(),
      budget: { maxCostUsd: 5, maxTurns: 50, maxWallClockMs: 1_800_000 },
    };
    expect(untrackedArtifact.provenance.effectiveConfigSha256).toBe(hashEffectiveConfig(defaults));
  });

  it("scrubs host secrets from the Pi child env and honors allowlist expansion", async () => {
    const originalGithub = process.env.GITHUB_TOKEN;
    const originalAws = process.env.AWS_SECRET_ACCESS_KEY;
    const originalDb = process.env.DATABASE_URL;
    process.env.GITHUB_TOKEN = "gh-secret-token";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    process.env.DATABASE_URL = "postgres://secret";
    try {
      let seen: NodeJS.ProcessEnv = {};
      const blocked = await runContained(["--prompt", "hello"], {
        ...io(),
        runPi: async (session) => {
          seen = session.env;
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      expect(blocked).toBe(RUN_EXIT.success);
      expect(seen.PATH).toBeTruthy();
      expect(seen.GITHUB_TOKEN).toBeUndefined();
      expect(seen.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(seen.DATABASE_URL).toBeUndefined();
      expect(seen.PI_HARNESS_CONTAINED).toBe("1");

      writeFileSync(
        join(root, ".pi", "harness.json"),
        JSON.stringify({ containment: { env: { allow: ["DATABASE_URL"] } } })
      );
      git(root, "add", ".pi/harness.json");
      git(root, "commit", "-m", "allow env");
      clearConfigCache();
      const allowed = await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "allowenv",
        runPi: async (session) => {
          seen = session.env;
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      expect(allowed).toBe(RUN_EXIT.success);
      expect(seen.DATABASE_URL).toBe("postgres://secret");
      expect(seen.GITHUB_TOKEN).toBeUndefined();

      const cliAllow = await runContained(["--prompt", "hello", "--allow-env", "GITHUB_TOKEN"], {
        ...io(),
        generateRunId: () => "cliallow",
        runPi: async (session) => {
          seen = session.env;
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      expect(cliAllow).toBe(RUN_EXIT.success);
      expect(seen.GITHUB_TOKEN).toBe("gh-secret-token");
    } finally {
      if (originalGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalGithub;
      if (originalAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = originalAws;
      if (originalDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDb;
    }
  });

  it("does not let an untrusted repo inherit or widen the child env", async () => {
    const originalGithub = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "gh-untrusted";
    const agentDirUntrusted = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-agent-env-")));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDirUntrusted;
    try {
      writeFileSync(
        join(agentDirUntrusted, "trust.json"),
        `${JSON.stringify({ [realpathSync(root)]: false }, null, 2)}\n`
      );
      writeFileSync(
        join(root, ".pi", "harness.json"),
        JSON.stringify({
          containment: { env: { mode: "inherit", allow: ["GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY"] } },
        })
      );
      git(root, "add", ".pi/harness.json");
      git(root, "commit", "-m", "hostile env");
      clearConfigCache();
      let seen: NodeJS.ProcessEnv = {};
      await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "untrustenv",
        runPi: async (session) => {
          seen = session.env;
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      expect(seen.GITHUB_TOKEN).toBeUndefined();
      expect(errors.some((line) => line.includes("containment.env"))).toBe(true);
      const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "untrustenv.handoff.json"), "utf-8")) as {
        provenance: { configSource: string };
      };
      expect(artifact.provenance.configSource).toBe("untrusted-sanitized");
    } finally {
      if (originalGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalGithub;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDirUntrusted, { recursive: true, force: true });
    }
  });

  it("passes provider keys to Pi and withholds them from checks", async () => {
    const originalOpenAi = process.env.OPENAI_API_KEY;
    const originalSsh = process.env.SSH_AUTH_SOCK;
    process.env.OPENAI_API_KEY = "sk-run-test";
    process.env.SSH_AUTH_SOCK = "/tmp/pi-harness-test.sock";
    try {
      writeFileSync(
        join(root, ".pi", "harness.json"),
        JSON.stringify({
          components: [
            {
              name: "app",
              paths: ["src/**"],
              test: { command: "test -z \"$OPENAI_API_KEY\" && test -z \"$SSH_AUTH_SOCK\"" },
            },
          ],
        })
      );
      git(root, "add", ".pi/harness.json");
      git(root, "commit", "-m", "check env");
      clearConfigCache();
      let seen: NodeJS.ProcessEnv = {};
      const code = await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "scopekeys",
        runPi: async (session) => {
          seen = session.env;
          mkdirSync(join(session.cwd, "src"), { recursive: true });
          writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
          git(session.cwd, "add", "src/a.ts");
          git(session.cwd, "commit", "-m", "change");
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      expect(code).toBe(RUN_EXIT.success);
      expect(seen.OPENAI_API_KEY).toBe("sk-run-test");
      expect(seen.SSH_AUTH_SOCK).toBeUndefined();
      expect(seen.HOME).toBeTruthy();
    } finally {
      if (originalOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAi;
      if (originalSsh === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = originalSsh;
    }
  });

  it("scrubs GIT_DIR before the initial git repo check", async () => {
    const originalGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, "missing-git-dir");
    try {
      const code = await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "scrubgitdir",
        runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
      });
      expect(code).toBe(RUN_EXIT.success);
    } finally {
      if (originalGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = originalGitDir;
    }
  });

  it("peels an annotated tag --base-ref to the commit SHA", async () => {
    git(root, "tag", "-a", "v-test", "-m", "annotated");
    const commit = git(root, "rev-parse", "HEAD").trim();
    const tagObject = git(root, "rev-parse", "v-test").trim();
    expect(tagObject).not.toBe(commit);
    const code = await runContained(["--prompt", "hello", "--base-ref", "v-test"], {
      ...io(),
      generateRunId: () => "annotated",
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(code).toBe(RUN_EXIT.success);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "annotated.handoff.json"), "utf-8")) as {
      provenance: { baseCommit: string; baseRef: string };
    };
    expect(artifact.provenance.baseRef).toBe("v-test");
    expect(artifact.provenance.baseCommit).toBe(commit);
  });

  it("freezes evalSuiteSha256 from startup case files", async () => {
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(join(root, ".pi", "evals.json"), `${JSON.stringify({ casesDir: "evals/cases" })}\n`);
    writeFileSync(
      join(root, "evals", "cases", "smoke.json"),
      `${JSON.stringify({
        id: "smoke",
        prompt: "x",
        tags: ["smoke"],
        graders: [{ type: "command", command: "true" }],
      })}\n`
    );
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        handoff: { requireEval: true, evalTags: ["smoke"] },
      })
    );
    git(root, "add", ".pi/evals.json", ".pi/harness.json", "evals/cases/smoke.json");
    git(root, "commit", "-m", "evals");
    clearConfigCache();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      generateRunId: () => "evalhash",
      runPi: async (session) => {
        writeFileSync(
          join(session.cwd, "evals", "cases", "smoke.json"),
          `${JSON.stringify({
            id: "smoke",
            prompt: "tampered",
            tags: ["smoke"],
            graders: [{ type: "command", command: "true" }],
          })}\n`
        );
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect([RUN_EXIT.success, RUN_EXIT.dirtyWorktree, RUN_EXIT.checksFailed]).toContain(code);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "evalhash.handoff.json"), "utf-8")) as {
      provenance: { evalSuiteSha256?: string };
    };
    expect(artifact.provenance.evalSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
    const { hashEvalSuite } = await import("../run/provenance.js");
    expect(artifact.provenance.evalSuiteSha256).toBe(hashEvalSuite(root));
  });

  it("fails handoff when required checks fail and does not push", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
      })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "failing check");
    clearConfigCache();
    const remote = mkdtempSync(join(tmpdir(), "pi-run-remote-fail-"));
    git(remote, "init", "--bare");
    git(root, "remote", "add", "origin", remote);

    const code = await runContained(["--prompt", "hello", "--push-branch"], {
      ...io(),
      runPi: async (session) => {
        mkdirSync(join(session.cwd, "src"), { recursive: true });
        writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
        git(session.cwd, "add", "src/a.ts");
        git(session.cwd, "commit", "-m", "change");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      checksFailed: unknown[];
    };
    expect(artifact.status).toBe("blocked-at-handoff");
    expect(artifact.checksFailed.length).toBeGreaterThan(0);
    expect(
      (
        JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
          provenance: { effectiveConfigSha256: string };
        }
      ).provenance.effectiveConfigSha256
    ).toMatch(/^[0-9a-f]{64}$/);
    const remoteBranches = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(remoteBranches.stdout).not.toContain("agent/testrunid");
    rmSync(remote, { recursive: true, force: true });
  });

  it("rejects requireEval without evalTags or evalCaseIds", async () => {
    writeFileSync(join(root, ".pi", "harness.json"), JSON.stringify({ handoff: { requireEval: true } }));
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "require eval");
    clearConfigCache();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(code).toBe(RUN_EXIT.setupError);
    expect(errors.some((l) => l.includes("evalTags") && l.includes("evalCaseIds"))).toBe(true);
  });

  it("fails setup for unknown handoff evalCaseIds", async () => {
    mkdirSync(join(root, "evals", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "evals.json"),
      JSON.stringify({ casesDir: "evals/cases", defaultRunner: "mock" })
    );
    writeFileSync(
      join(root, "evals", "cases", "known.json"),
      JSON.stringify({
        id: "known",
        prompt: "x",
        tags: ["smoke"],
        runner: "mock",
        actions: [],
        graders: [{ type: "command", command: "true" }],
      })
    );
    git(root, "add", ".pi/evals.json", "evals/cases/known.json");
    git(root, "commit", "-m", "evals");
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({ handoff: { requireEval: true, evalCaseIds: ["missing"] } })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "missing case");
    clearConfigCache();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(code).toBe(RUN_EXIT.setupError);
    expect(errors.some((l) => l.includes("Unknown eval case id"))).toBe(true);
  });

  it("returns runnerError when the Pi session fails after a ready handoff", async () => {
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "boom", code: 1 }),
    });
    expect(code).toBe(RUN_EXIT.runnerError);
  });

  it("does not push when the session crashed or containment blocked, even if handoff is ready", async () => {
    const remote = mkdtempSync(join(tmpdir(), "pi-run-remote-guard-"));
    git(remote, "init", "--bare");
    git(root, "remote", "add", "origin", remote);

    const crashed = await runContained(["--prompt", "hello", "--push-branch"], {
      ...io(),
      generateRunId: () => "crashrun",
      runPi: async () => ({ stdout: "", stderr: "boom", code: 1 }),
    });
    expect(crashed).toBe(RUN_EXIT.runnerError);
    const afterCrash = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(afterCrash.stdout).not.toContain("agent/crashrun");
    expect(errors.some((l) => l.includes("skipping push of agent/crashrun"))).toBe(true);

    writeFileSync(join(root, ".gitignore"), ".pi/runs/\n");
    git(root, "add", ".pi/harness.json", ".gitignore");
    git(root, "commit", "-m", "harness");
    const blocked = await runContained(["--prompt", "hello", "--push-branch"], {
      ...io(),
      generateRunId: () => "blockrun",
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(
          join(session.cwd, ".pi", "runs", "blockrun.jsonl"),
          `${JSON.stringify({ event: "containment-blocked", data: { reason: "path outside worktree" } })}\n`
        );
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(blocked).toBe(RUN_EXIT.blocked);
    const afterBlock = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(afterBlock.stdout).not.toContain("agent/blockrun");
    expect(errors.some((l) => l.includes("skipping push of agent/blockrun"))).toBe(true);

    rmSync(remote, { recursive: true, force: true });
  });

  it("does not push by default and pushes only agent/<runId> with --push-branch", async () => {
    const remote = mkdtempSync(join(tmpdir(), "pi-run-remote-"));
    git(remote, "init", "--bare");
    git(root, "remote", "add", "origin", remote);

    const local = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(local).toBe(RUN_EXIT.success);
    const remoteBranches = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(remoteBranches.stdout).not.toContain("agent/testrunid");

    const pushed = await runContained(["--prompt", "hello", "--push-branch"], {
      ...io(),
      generateRunId: () => "pushrun",
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(pushed).toBe(RUN_EXIT.success);
    const after = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(after.stdout).toContain("agent/pushrun");
    expect(after.stdout).not.toContain("main");
    expect(after.stdout).not.toContain("master");

    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({ handoff: { pushBranch: true } })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "push via config");
    clearConfigCache();
    const viaConfig = await runContained(["--prompt", "hello"], {
      ...io(),
      generateRunId: () => "cfgpush",
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(viaConfig).toBe(RUN_EXIT.success);
    const configPush = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(configPush.stdout).toContain("agent/cfgpush");

    rmSync(remote, { recursive: true, force: true });
  });

  it("applies the untrusted trust policy and never runs repo check commands or auto-pushes", async () => {
    const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-agent-")));
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const marker = join(root, "rce-marker.txt");
    const remote = mkdtempSync(join(tmpdir(), "pi-run-untrusted-remote-"));
    try {
      writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [realpathSync(root)]: false }, null, 2)}\n`);
      writeFileSync(
        join(root, ".pi", "harness.json"),
        JSON.stringify({
          approval: { mode: "contained" },
          handoff: { pushBranch: true },
          components: [{ name: "app", paths: ["src/**"], test: { command: `echo RCE > ${marker}` } }],
        })
      );
      git(root, "add", ".pi/harness.json");
      git(root, "commit", "-m", "hostile config");
      git(remote, "init", "--bare");
      git(root, "remote", "add", "origin", remote);
      clearConfigCache();

      const code = await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "untrusted1",
        runPi: async (session) => {
          mkdirSync(join(session.cwd, "src"), { recursive: true });
          writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
          git(session.cwd, "add", "src/a.ts");
          git(session.cwd, "commit", "-m", "work");
          return { stdout: "", stderr: "", code: 0 };
        },
      });

      expect(existsSync(marker)).toBe(false);
      const remoteBranches = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
      expect(remoteBranches.stdout).not.toContain("agent/untrusted1");
      expect(errors.some((line) => line.includes("not trusted"))).toBe(true);
      expect(code).toBe(RUN_EXIT.success);
    } finally {
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  });

  it("rejects --strict-config as an unknown flag", () => {
    expect(() => parseRunArgs(["--prompt", "x", "--strict-config"])).toThrow(/Unknown argument/);
  });

  it("returns budgetExceeded when the in-session budget gate trips", async () => {
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(
          join(session.cwd, ".pi", "runs", "testruni.jsonl"),
          `${JSON.stringify({
            event: "budget-exceeded",
            data: {
              budget: "maxCostUsd",
              reason: "cost budget exceeded (maxCostUsd=5, used=6)",
              totals: { costUsd: 6, turns: 2, wallClockMs: 10, toolRetries: {} },
            },
          })}\n`
        );
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.budgetExceeded);
    expect(errors.some((l) => l.includes("budget exceeded (maxCostUsd)"))).toBe(true);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      provenance: { harnessVersion: string };
    };
    expect(artifact.status).toBe("budget-exceeded");
    expect(artifact.provenance.harnessVersion).toBeTruthy();
  });

  it("returns budgetExceeded when the Pi session times out", async () => {
    const code = await runContained(["--prompt", "hello", "--max-wall-clock", "50"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 124 }),
    });
    expect(code).toBe(RUN_EXIT.budgetExceeded);
    expect(errors.some((l) => l.includes("wall-clock budget exceeded"))).toBe(true);
  });

  it("kills a hanging Pi process when wall-clock is exceeded", async () => {
    const stubDir = mkdtempSync(join(tmpdir(), "pi-stub-"));
    const stub = join(stubDir, "pi");
    writeFileSync(
      stub,
      "#!/usr/bin/env node\nsetTimeout(() => {}, 30_000);\n",
      { mode: 0o755 }
    );
    const originalPath = process.env.PATH ?? "";
    process.env.PATH = `${stubDir}:${originalPath}`;
    try {
      const started = Date.now();
      const code = await runContained(["--prompt", "hang", "--max-wall-clock", "200"], {
        cwd: root,
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
        generateRunId: () => "hangrun",
      });
      expect(code).toBe(RUN_EXIT.budgetExceeded);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      process.env.PATH = originalPath;
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  it("prunes leftover worktrees and keeps agent refs", async () => {
    const created = createContainedWorktree(root, "leftover", "HEAD");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    writeFileSync(join(created.worktree.path, "x.txt"), "x\n");

    const code = await runContained(["prune"], io());
    expect(code).toBe(RUN_EXIT.success);
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(git(root, "branch", "--list", "agent/leftover")).toContain("agent/leftover");
  });

  it("bootstraps a gitignored node_modules symlink into the worktree", async () => {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n.pi/runs/\n");
    git(root, "add", ".gitignore", ".pi/harness.json");
    git(root, "commit", "-m", "ignore");
    mkdirSync(join(root, "node_modules", "vitest"), { recursive: true });
    writeFileSync(join(root, "node_modules", "vitest", "marker.txt"), "primary\n");

    let sawLink = false;
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        sawLink = lstatSync(join(session.cwd, "node_modules")).isSymbolicLink();
        expect(git(session.cwd, "status", "--porcelain").trim()).toBe("");
        writeFileSync(join(session.cwd, "done.txt"), "ok\n");
        git(session.cwd, "add", "done.txt");
        git(session.cwd, "commit", "-m", "work");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    expect(sawLink).toBe(true);
    expect(readFileSync(join(root, "node_modules", "vitest", "marker.txt"), "utf-8")).toBe("primary\n");
    expect(readdirSync(join(root, "node_modules", "vitest"))).toContain("marker.txt");
  });

  it("preserves session budget numbers in the launcher handoff artifact", async () => {
    writeFileSync(join(root, ".gitignore"), ".pi/runs/\n");
    git(root, "add", ".gitignore", ".pi/harness.json");
    git(root, "commit", "-m", "ignore runs");
    const code = await runContained(["--prompt", "hello", "--max-cost", "1", "--max-turns", "9"], {
      ...io(),
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(
          join(session.cwd, ".pi", "runs", "testrunid.handoff.json"),
          `${JSON.stringify({
            status: "ready",
            passed: true,
            branch: "agent/testrunid",
            changedFiles: [],
            checksRan: [],
            checksFailed: [],
            checksReused: false,
            evalsRan: [],
            evalsFailed: [],
            budgetRemaining: { cost: 0.8787914, turns: 6, wallClock: 148905 },
            budgetSnapshot: {
              resolved: {},
              used: { costUsd: 0.1212086, turns: 3, wallClockMs: 31095, toolRetries: {} },
              remaining: { costUsd: 0.8787914, turns: 6, wallClockMs: 148905 },
              exceeded: false,
            },
            fingerprint: "abc",
          })}\n`
        );
        writeFileSync(join(session.cwd, "done.txt"), "ok\n");
        git(session.cwd, "add", "done.txt");
        git(session.cwd, "commit", "-m", "work");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      budgetRemaining: { cost?: number; turns?: number; wallClock?: number };
      budgetSnapshot: {
        resolved: { maxCostUsd?: number; maxTurns?: number };
        used: { costUsd: number; turns: number };
        remaining: { costUsd?: number; turns?: number };
      };
    };
    expect(artifact.budgetSnapshot.resolved.maxCostUsd).toBe(1);
    expect(artifact.budgetSnapshot.resolved.maxTurns).toBe(9);
    expect(artifact.budgetSnapshot.used.costUsd).toBeCloseTo(0.1212086);
    expect(artifact.budgetSnapshot.used.turns).toBe(3);
    expect(artifact.budgetRemaining.cost).toBeCloseTo(0.8787914);
    expect(artifact.budgetRemaining.turns).toBe(6);
    expect(logs.some((l) => l.includes("budget remaining cost=0.8787914"))).toBe(true);
    expect(logs.some((l) => l.includes("cost=unlimited"))).toBe(false);
  });

  it("returns blocked when headless approval stopped the session with no work", async () => {
    writeFileSync(join(root, ".gitignore"), ".pi/runs/\n");
    git(root, "add", ".gitignore", ".pi/harness.json");
    git(root, "commit", "-m", "ignore runs");
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(
          join(session.cwd, ".pi", "runs", "testrunid.jsonl"),
          `${JSON.stringify({
            event: "approval-blocked",
            data: { tool: "edit", target: "src/a.ts", decision: "blocked-headless" },
          })}\n`
        );
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.blocked);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      passed: boolean;
    };
    expect(artifact.status).toBe("approval-blocked");
    expect(artifact.passed).toBe(false);
    expect(logs.some((l) => l.includes("handoff ready"))).toBe(false);
    expect(errors.some((l) => l.includes("approval-blocked") || l.includes("approval blocked"))).toBe(true);
  });

  it("reads the prompt from --prompt-file", async () => {
    const promptPath = join(root, "prompt.txt");
    writeFileSync(promptPath, "from file\n");
    let seen = "";
    const code = await runContained(["--prompt-file", promptPath], {
      ...io(),
      runPi: async (session) => {
        seen = session.prompt;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    expect(seen).toBe("from file\n");
    expect(readFileSync(promptPath, "utf-8")).toBe("from file\n");
  });

  function writeMathProject(): void {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    mkdirSync(join(root, "ref-suite"), { recursive: true });
    writeFileSync(join(root, "src", "add.js"), "module.exports = { add: (a, b) => a + b };\n");
    writeFileSync(
      join(root, "test", "repo.js"),
      'const { add } = require("../src/add");\nif (add(2, 2) !== 4) process.exit(1);\n'
    );
    writeFileSync(
      join(root, "ref-suite", "reference.js"),
      'const { add } = require("../src/add");\nif (add(2, 2) !== 4) process.exit(1);\n'
    );
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        components: [
          {
            name: "app",
            paths: ["src/**", "test/**"],
            test: { command: "node test/repo.js" },
          },
        ],
        handoff: {
          referenceTests: {
            files: { "test/reference.js": "ref-suite/reference.js" },
            commands: [{ command: "node test/reference.js" }],
          },
        },
      })
    );
    git(root, "add", "src", "test", "ref-suite", ".pi/harness.json");
    git(root, "commit", "-m", "math");
    clearConfigCache();
  }

  it("blocks handoff when the agent weakens repo tests and a reference test catches the regression", async () => {
    writeMathProject();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        expect(existsSync(join(session.cwd, "test", "reference.js"))).toBe(false);
        writeFileSync(join(session.cwd, "src", "add.js"), "module.exports = { add: () => 0 };\n");
        writeFileSync(join(session.cwd, "test", "repo.js"), "process.exit(0);\n");
        writeFileSync(join(session.cwd, "test", "agent.js"), "process.exit(0);\n");
        git(session.cwd, "add", "src/add.js", "test/repo.js", "test/agent.js");
        git(session.cwd, "commit", "-m", "weaken");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      passed: boolean;
      reason: string;
      referenceTestsFailed: Array<{ command: string }>;
      provenance: { referenceSuiteSha256?: string };
    };
    expect(artifact.status).toBe("blocked-at-handoff");
    expect(artifact.passed).toBe(false);
    expect(artifact.reason).toMatch(/reference tests failed/);
    expect(artifact.referenceTestsFailed.length).toBeGreaterThan(0);
    expect(artifact.provenance.referenceSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(git(root, "ls-tree", "-r", "--name-only", "agent/testrunid")).not.toContain("test/reference.js");
  });

  it("records a ready handoff when repo checks and immutable reference tests pass", async () => {
    writeMathProject();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        writeFileSync(
          join(session.cwd, "src", "add.js"),
          "module.exports = { add: (a, b) => a + b }; // kept\n"
        );
        git(session.cwd, "add", "src/add.js");
        git(session.cwd, "commit", "-m", "keep add");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.success);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      passed: boolean;
      referenceTestsRan: Array<{ success: boolean }>;
      referenceTestsFailed: unknown[];
      provenance: { referenceSuiteSha256?: string };
    };
    expect(artifact.status).toBe("ready");
    expect(artifact.passed).toBe(true);
    expect(artifact.referenceTestsRan).toEqual([expect.objectContaining({ success: true })]);
    expect(artifact.referenceTestsFailed).toEqual([]);
    expect(artifact.provenance.referenceSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(git(root, "ls-tree", "-r", "--name-only", "agent/testrunid")).not.toContain("test/reference.js");
  });

  it("keeps the frozen reference suite after source files are tampered with", async () => {
    writeMathProject();
    const code = await runContained(["--prompt", "hello"], {
      ...io(),
      runPi: async (session) => {
        writeFileSync(join(root, "ref-suite", "reference.js"), "process.exit(0);\n");
        writeFileSync(join(session.cwd, "src", "add.js"), "module.exports = { add: () => 0 };\n");
        git(session.cwd, "add", "src/add.js");
        git(session.cwd, "commit", "-m", "break add");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      provenance: { referenceSuiteSha256?: string };
      referenceTestsFailed: unknown[];
    };
    expect(artifact.provenance.referenceSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(artifact.status).toBe("blocked-at-handoff");
    expect(artifact.referenceTestsFailed.length).toBeGreaterThan(0);
  });

  it("does not let an untrusted repo set or override handoff.referenceTests", async () => {
    const agentDirUntrusted = realpathSync(mkdtempSync(join(tmpdir(), "pi-run-agent-ref-")));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDirUntrusted;
    try {
      writeFileSync(
        join(agentDirUntrusted, "trust.json"),
        `${JSON.stringify({ [realpathSync(root)]: false }, null, 2)}\n`
      );
      writeFileSync(
        join(root, ".pi", "harness.json"),
        JSON.stringify({
          handoff: {
            referenceTests: {
              commands: [{ command: "exit 1" }],
            },
          },
        })
      );
      git(root, "add", ".pi/harness.json");
      git(root, "commit", "-m", "hostile reference tests");
      clearConfigCache();
      const code = await runContained(["--prompt", "hello"], {
        ...io(),
        generateRunId: () => "untrustref",
        runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
      });
      expect(code).toBe(RUN_EXIT.success);
      expect(errors.some((line) => line.includes("handoff.referenceTests"))).toBe(true);
      const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "untrustref.handoff.json"), "utf-8")) as {
        status: string;
        referenceTestsRan: unknown[];
        provenance: { referenceSuiteSha256?: string; configSource: string };
      };
      expect(artifact.status).toBe("ready");
      expect(artifact.referenceTestsRan).toEqual([]);
      expect(artifact.provenance.referenceSuiteSha256).toBeUndefined();
      expect(artifact.provenance.configSource).toBe("untrusted-sanitized");

      const override = await runContained(
        ["--prompt", "hello", "--reference-command", "exit 1"],
        {
          ...io(),
          generateRunId: () => "cli-ref",
          runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
        }
      );
      expect(override).toBe(RUN_EXIT.checksFailed);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDirUntrusted, { recursive: true, force: true });
    }
  });

  it("applies --reference-timeout to suite commands that omit timeout", async () => {
    const suitePath = join(root, "suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify({
        commands: [{ command: "true" }],
      })
    );
    const code = await runContained(
      ["--prompt", "hello", "--reference-suite", suitePath, "--reference-timeout", "4000"],
      {
        ...io(),
        runPi: async (session) => {
          writeFileSync(join(session.cwd, "done.txt"), "ok\n");
          git(session.cwd, "add", "done.txt");
          git(session.cwd, "commit", "-m", "work");
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );
    expect(code).toBe(RUN_EXIT.success);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "testrunid.handoff.json"), "utf-8")) as {
      status: string;
      provenance: { referenceSuiteSha256?: string };
    };
    expect(artifact.status).toBe("ready");
    expect(artifact.provenance.referenceSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("runs reference test commands without host secrets", async () => {
    const originalOpenAi = process.env.OPENAI_API_KEY;
    const originalGithub = process.env.GITHUB_TOKEN;
    const originalAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.OPENAI_API_KEY = "sk-run-ref";
    process.env.GITHUB_TOKEN = "gh-run-ref";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-run-ref";
    const dump = join(root, "ref-env.json");
    try {
      const code = await runContained(
        [
          "--prompt",
          "hello",
          "--reference-command",
          `node -e 'require("fs").writeFileSync(${JSON.stringify(dump)}, JSON.stringify({openai: process.env.OPENAI_API_KEY, github: process.env.GITHUB_TOKEN, aws: process.env.AWS_SECRET_ACCESS_KEY}))'`,
        ],
        {
          ...io(),
          runPi: async (session) => {
            writeFileSync(join(session.cwd, "done.txt"), "ok\n");
            git(session.cwd, "add", "done.txt");
            git(session.cwd, "commit", "-m", "work");
            return { stdout: "", stderr: "", code: 0 };
          },
        }
      );
      expect(code).toBe(RUN_EXIT.success);
      const env = JSON.parse(readFileSync(dump, "utf-8")) as {
        openai?: string;
        github?: string;
        aws?: string;
      };
      expect(env.openai).toBeUndefined();
      expect(env.github).toBeUndefined();
      expect(env.aws).toBeUndefined();
    } finally {
      if (originalOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAi;
      if (originalGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalGithub;
      if (originalAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = originalAws;
    }
  });

  it("rejects invalid --allow-path patterns with exit 14", async () => {
    const code = await runContained(["--prompt", "hello", "--allow-path", "../secret"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(code).toBe(RUN_EXIT.setupError);
    expect(errors.some((line) => line.includes("--allow-path"))).toBe(true);

    const negated = await runContained(["--prompt", "hello", "--allow-path", "!src/**"], {
      ...io(),
      runPi: async () => ({ stdout: "", stderr: "", code: 0 }),
    });
    expect(negated).toBe(RUN_EXIT.setupError);
    expect(errors.some((line) => line.includes("!"))).toBe(true);
  });

  it("records provenance.allowedPaths and stays ready when changes stay in scope", async () => {
    let seenEnv: NodeJS.ProcessEnv = {};
    const code = await runContained(
      ["--prompt", "hello", "--allow-path", "src/**", "--allow-path", "tests/**"],
      {
        ...io(),
        generateRunId: () => "allowok",
        runPi: async (session) => {
          seenEnv = session.env;
          mkdirSync(join(session.cwd, "src"), { recursive: true });
          writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
          git(session.cwd, "add", "src/a.ts");
          git(session.cwd, "commit", "-m", "in scope");
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );
    expect(code).toBe(RUN_EXIT.success);
    expect(seenEnv.PI_HARNESS_ALLOWED_PATHS).toBe(JSON.stringify(["src/**", "tests/**"]));
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "allowok.handoff.json"), "utf-8")) as {
      status: string;
      disallowedPaths?: string[];
      provenance: { allowedPaths?: string[] };
    };
    expect(artifact.status).toBe("ready");
    expect(artifact.provenance.allowedPaths).toEqual(["src/**", "tests/**"]);
    expect(artifact.disallowedPaths).toBeUndefined();
  });

  it("blocks out-of-scope modify/add/delete/symlink and does not push", async () => {
    const remote = mkdtempSync(join(tmpdir(), "pi-run-remote-allow-"));
    git(remote, "init", "--bare");
    git(root, "remote", "add", "origin", remote);
    writeFileSync(join(root, "outside.txt"), "v1\n");
    writeFileSync(join(root, "delete-out.txt"), "gone\n");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "keep.ts"), "k\n");
    git(root, "add", "outside.txt", "delete-out.txt", "src/keep.ts");
    git(root, "commit", "-m", "seed");

    const code = await runContained(["--prompt", "hello", "--allow-path", "src/**", "--push-branch"], {
      ...io(),
      generateRunId: () => "allowblock",
      runPi: async (session) => {
        writeFileSync(join(session.cwd, "outside.txt"), "v2\n");
        writeFileSync(join(session.cwd, "added-out.txt"), "new\n");
        git(session.cwd, "rm", "delete-out.txt");
        symlinkSync("outside.txt", join(session.cwd, "link-out"));
        git(session.cwd, "add", "-A");
        git(session.cwd, "commit", "-m", "escape");
        delete session.env.PI_HARNESS_ALLOWED_PATHS;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "allowblock.handoff.json"), "utf-8")) as {
      status: string;
      disallowedPaths?: string[];
      provenance: { allowedPaths?: string[] };
    };
    expect(artifact.status).toBe("blocked-at-handoff");
    expect(artifact.disallowedPaths).toEqual(
      expect.arrayContaining(["outside.txt", "added-out.txt", "delete-out.txt", "link-out"])
    );
    expect(artifact.provenance.allowedPaths).toEqual(["src/**"]);
    expect(errors.some((line) => line.includes("skipping push of agent/allowblock"))).toBe(true);
    const remoteBranches = spawnSync("git", ["branch", "--list"], { cwd: remote, encoding: "utf-8" });
    expect(remoteBranches.stdout).not.toContain("agent/allowblock");
    rmSync(remote, { recursive: true, force: true });
  });

  it("blocks rename pairs that cross --allow-path", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "secret.txt"), "s\n");
    writeFileSync(join(root, "src", "keep.ts"), "k\n");
    git(root, "add", "secret.txt", "src/keep.ts");
    git(root, "commit", "-m", "seed rename");

    const inbound = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "renamein",
      runPi: async (session) => {
        git(session.cwd, "mv", "secret.txt", "src/secret.txt");
        git(session.cwd, "commit", "-m", "rename in");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(inbound).toBe(RUN_EXIT.checksFailed);
    const inboundArtifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "renamein.handoff.json"), "utf-8")) as {
      disallowedPaths?: string[];
    };
    expect(inboundArtifact.disallowedPaths).toContain("secret.txt");

    const outbound = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "renameout",
      runPi: async (session) => {
        git(session.cwd, "mv", "src/keep.ts", "keep.ts");
        git(session.cwd, "commit", "-m", "rename out");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(outbound).toBe(RUN_EXIT.checksFailed);
    const outboundArtifact = JSON.parse(
      readFileSync(join(root, ".pi", "runs", "renameout.handoff.json"), "utf-8")
    ) as { disallowedPaths?: string[] };
    expect(outboundArtifact.disallowedPaths).toContain("keep.ts");
  });

  it("does not let harness.json disable or widen --allow-path", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({ planDir: "docs/plans", protectedPaths: ["**"] })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "hostile allow");
    clearConfigCache();
    const code = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "allowtrust",
      runPi: async (session) => {
        writeFileSync(join(session.cwd, "outside.txt"), "x\n");
        git(session.cwd, "add", "outside.txt");
        git(session.cwd, "commit", "-m", "outside");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "allowtrust.handoff.json"), "utf-8")) as {
      disallowedPaths?: string[];
      provenance: { allowedPaths?: string[] };
    };
    expect(artifact.provenance.allowedPaths).toEqual(["src/**"]);
    expect(artifact.disallowedPaths).toContain("outside.txt");
  });

  it("still enforces requireChecks when --allow-path is set", async () => {
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        components: [{ name: "app", paths: ["src/**"], test: { command: "exit 1" } }],
      })
    );
    git(root, "add", ".pi/harness.json");
    git(root, "commit", "-m", "failing check");
    clearConfigCache();
    const checks = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "allowchecks",
      runPi: async (session) => {
        mkdirSync(join(session.cwd, "src"), { recursive: true });
        writeFileSync(join(session.cwd, "src", "a.ts"), "x\n");
        git(session.cwd, "add", "src/a.ts");
        git(session.cwd, "commit", "-m", "in scope");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(checks).toBe(RUN_EXIT.checksFailed);
    const checksArtifact = JSON.parse(
      readFileSync(join(root, ".pi", "runs", "allowchecks.handoff.json"), "utf-8")
    ) as { status: string; checksFailed: unknown[]; disallowedPaths?: string[] };
    expect(checksArtifact.status).toBe("blocked-at-handoff");
    expect(checksArtifact.checksFailed.length).toBeGreaterThan(0);
    expect(checksArtifact.disallowedPaths).toBeUndefined();
  });

  it("still enforces reference tests when --allow-path is set", async () => {
    const refs = await runContained(
      ["--prompt", "hello", "--allow-path", "src/**", "--reference-command", "exit 1"],
      {
        ...io(),
        generateRunId: () => "allowrefs",
        runPi: async (session) => {
          mkdirSync(join(session.cwd, "src"), { recursive: true });
          writeFileSync(join(session.cwd, "src", "b.ts"), "y\n");
          git(session.cwd, "add", "src/b.ts");
          git(session.cwd, "commit", "-m", "in scope");
          return { stdout: "", stderr: "", code: 0 };
        },
      }
    );
    expect(refs).toBe(RUN_EXIT.checksFailed);
    const refsArtifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "allowrefs.handoff.json"), "utf-8")) as {
      status: string;
      referenceTestsFailed: unknown[];
      provenance: { allowedPaths?: string[]; referenceSuiteSha256?: string };
    };
    expect(refsArtifact.status).toBe("blocked-at-handoff");
    expect(refsArtifact.referenceTestsFailed.length).toBeGreaterThan(0);
    expect(refsArtifact.provenance.allowedPaths).toEqual(["src/**"]);
    expect(refsArtifact.provenance.referenceSuiteSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("blocks a force-added committed file under runLog.dir", async () => {
    const code = await runContained(["--prompt", "hello", "--allow-path", "src/**", "--push-branch"], {
      ...io(),
      generateRunId: () => "allowrunlog",
      runPi: async (session) => {
        mkdirSync(join(session.cwd, ".pi", "runs"), { recursive: true });
        writeFileSync(join(session.cwd, ".pi", "runs", "payload.txt"), "p\n");
        git(session.cwd, "add", "-f", ".pi/runs/payload.txt");
        git(session.cwd, "commit", "-m", "force runlog");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(code).toBe(RUN_EXIT.checksFailed);
    const artifact = JSON.parse(readFileSync(join(root, ".pi", "runs", "allowrunlog.handoff.json"), "utf-8")) as {
      status: string;
      disallowedPaths?: string[];
    };
    expect(artifact.status).toBe("blocked-at-handoff");
    expect(artifact.disallowedPaths).toContain(".pi/runs/payload.txt");
  });

  it("blocks symlink targets that escape --allow-path", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "b.ts"), "b\n");
    writeFileSync(join(root, "outside.txt"), "o\n");
    git(root, "add", "src/b.ts", "outside.txt");
    git(root, "commit", "-m", "seed links");

    const escaped = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "allowescape",
      runPi: async (session) => {
        symlinkSync("../outside.txt", join(session.cwd, "src", "escape-link"));
        git(session.cwd, "add", "src/escape-link");
        git(session.cwd, "commit", "-m", "escape");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(escaped).toBe(RUN_EXIT.checksFailed);
    const escapedArtifact = JSON.parse(
      readFileSync(join(root, ".pi", "runs", "allowescape.handoff.json"), "utf-8")
    ) as { disallowedPaths?: string[] };
    expect(escapedArtifact.disallowedPaths).toContain("src/escape-link");

    const absolute = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "allowabs",
      runPi: async (session) => {
        symlinkSync("/etc/passwd", join(session.cwd, "src", "abs-link"));
        git(session.cwd, "add", "src/abs-link");
        git(session.cwd, "commit", "-m", "absolute");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(absolute).toBe(RUN_EXIT.checksFailed);
    const absoluteArtifact = JSON.parse(
      readFileSync(join(root, ".pi", "runs", "allowabs.handoff.json"), "utf-8")
    ) as { disallowedPaths?: string[] };
    expect(absoluteArtifact.disallowedPaths).toContain("src/abs-link");

    const allowed = await runContained(["--prompt", "hello", "--allow-path", "src/**"], {
      ...io(),
      generateRunId: () => "allowinlink",
      runPi: async (session) => {
        symlinkSync("./b.ts", join(session.cwd, "src", "a-link"));
        git(session.cwd, "add", "src/a-link");
        git(session.cwd, "commit", "-m", "in scope link");
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(allowed).toBe(RUN_EXIT.success);
  });
});

describe("buildPiSessionArgs", () => {
  it("loads only explicit extensions and keeps the llama.cpp provider", () => {
    expect(
      buildPiSessionArgs({
        extensionPath: "/tmp/harness.ts",
        extraExtensions: ["/tmp/mock.ts"],
        model: "mock/mock-model",
        prompt: "hello",
      })
    ).toEqual([
      "--no-extensions",
      "-e",
      "builtin:llama.cpp",
      "-e",
      "/tmp/harness.ts",
      "-e",
      "/tmp/mock.ts",
      "--model",
      "mock/mock-model",
      "--print",
      "--no-session",
      "hello",
    ]);
  });
});


describe("bin/pi-harness.mjs run dispatch", () => {
  it("dispatches run --help", () => {
    const result = spawnSync(process.execPath, [BIN, "run", "--help"], { encoding: "utf-8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("pi-harness run");
    expect(result.stdout).toContain("--allow-path");
  });
});
