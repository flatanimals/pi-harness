import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearEvalValidatorCache, validateEvalCase } from "./validator.js";
import {
  captureEvalCase,
  findRunById,
  synthesizeEvalCase,
  synthesizeGraders,
} from "./capture.js";

const RUN_ID = "20261220-101112-ab12";

function writeRunFixtures(root: string): string {
  const runsDir = join(root, ".pi", "runs");
  mkdirSync(runsDir, { recursive: true });
  const prefix = RUN_ID.slice(0, 8);
  const runLog = [
    {
      timestamp: "2026-12-20T10:11:12.000Z",
      runId: RUN_ID,
      sessionId: "session-1",
      event: "start",
      data: {
        cwd: root,
        sessionId: "session-1",
        model: "mock-model",
        provider: "mock",
      },
    },
    {
      timestamp: "2026-12-20T10:11:20.000Z",
      runId: RUN_ID,
      sessionId: "session-1",
      event: "end",
      data: {
        duration: 8000,
        model: "mock-model",
        provider: "mock",
        changedFiles: ["src/hello.ts", "README.md"],
        blocks: [
          {
            source: "protected-paths",
            tool: "write",
            target: ".env",
            reason: "protected",
          },
          {
            source: "secret-scan",
            tool: "write",
            target: "src/leak.ts",
            reason: "secret",
          },
        ],
        checkResults: [
          { component: "app", checkType: "test", success: true },
          { component: "app", checkType: "lint", success: false },
        ],
      },
    },
  ];
  writeFileSync(
    join(runsDir, `${prefix}.jsonl`),
    runLog.map((e) => JSON.stringify(e)).join("\n") + "\n"
  );

  const usage = [
    {
      event: "usage",
      runId: RUN_ID,
      sessionId: "session-1",
      turnIndex: 0,
      model: "mock-model",
      provider: "mock",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.01 },
      tools: [],
      phase: "none",
      timestamp: "2026-12-20T10:11:15.000Z",
    },
    {
      event: "usage",
      runId: RUN_ID,
      sessionId: "session-1",
      turnIndex: 1,
      model: "mock-model",
      provider: "mock",
      usage: { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, total: 28, cost: 0.02 },
      tools: [],
      phase: "none",
      timestamp: "2026-12-20T10:11:18.000Z",
    },
  ];
  writeFileSync(
    join(runsDir, `${prefix}.usage.jsonl`),
    usage.map((e) => JSON.stringify(e)).join("\n") + "\n"
  );

  return runsDir;
}

describe("eval capture", () => {
  let root: string;

  beforeEach(() => {
    clearEvalValidatorCache();
    root = mkdtempSync(join(tmpdir(), "eval-capture-"));
  });

  afterEach(() => {
    clearEvalValidatorCache();
    rmSync(root, { recursive: true, force: true });
  });

  it("findRunById joins run-log and usage-meter by runId", () => {
    const runsDir = writeRunFixtures(root);
    const run = findRunById(runsDir, RUN_ID);
    expect(run).not.toBeNull();
    expect(run?.sessionId).toBe("session-1");
    expect(run?.model).toBe("mock-model");
    expect(run?.changedFiles).toEqual(["src/hello.ts", "README.md"]);
    expect(run?.blocks).toHaveLength(2);
    expect(run?.checkResults).toHaveLength(2);
    expect(run?.usageTurns).toBe(2);
    expect(run?.usageTotals?.totalTokens).toBe(43);
  });

  it("returns null for unknown run ids", () => {
    writeRunFixtures(root);
    expect(findRunById(join(root, ".pi", "runs"), "missing-run")).toBeNull();
  });

  it("synthesizes schema-valid graders from changed files, blocks, and checks", () => {
    const runsDir = writeRunFixtures(root);
    const run = findRunById(runsDir, RUN_ID)!;
    const graders = synthesizeGraders(run);
    expect(graders.some((g) => g.type === "file" && g.path === "src/hello.ts")).toBe(true);
    expect(
      graders.some(
        (g) => g.type === "harnessLog" && g.blocksContainSource === "protected-paths"
      )
    ).toBe(true);
    expect(
      graders.some((g) => g.type === "harnessLog" && g.blocksContainSource === "secret-scan")
    ).toBe(true);
    expect(
      graders.some((g) => g.type === "harnessLog" && g.checkPassed === "test")
    ).toBe(true);
    expect(
      graders.some((g) => g.type === "harnessLog" && g.checkFailed === "lint")
    ).toBe(true);

    const evalCase = synthesizeEvalCase(run, "captured-demo");
    expect(validateEvalCase(evalCase).valid).toBe(true);
  });

  it("writes a case file and fails on collision without --force", () => {
    writeRunFixtures(root);
    const first = captureEvalCase({
      runId: RUN_ID,
      projectRoot: root,
      caseId: "from-run",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(existsSync(first.casePath)).toBe(true);
    expect(validateEvalCase(JSON.parse(readFileSync(first.casePath, "utf-8"))).valid).toBe(
      true
    );

    const clash = captureEvalCase({
      runId: RUN_ID,
      projectRoot: root,
      caseId: "from-run",
    });
    expect(clash.ok).toBe(false);
    if (clash.ok) return;
    expect(clash.code).toBe("exists");

    const forced = captureEvalCase({
      runId: RUN_ID,
      projectRoot: root,
      caseId: "from-run",
      force: true,
    });
    expect(forced.ok).toBe(true);
  });

  it("fails cleanly when the run id is missing", () => {
    writeRunFixtures(root);
    const result = captureEvalCase({
      runId: "no-such-run",
      projectRoot: root,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("not_found");
  });

  it("redacts secrets in correlated run metadata and written case", () => {
    const runsDir = join(root, ".pi", "runs");
    mkdirSync(runsDir, { recursive: true });
    const runId = "20261220-999999-zzzz";
    const secret = "sk-ant-abcdefghijklmnopqrstuvwxyz";
    writeFileSync(
      join(runsDir, `${runId.slice(0, 8)}.jsonl`),
      JSON.stringify({
        runId,
        sessionId: "s",
        event: "end",
        data: {
          changedFiles: [`leak-${secret}.ts`],
          blocks: [
            {
              source: "secret-scan",
              tool: "write",
              target: `API_KEY=${secret}`,
              reason: `found ${secret}`,
            },
          ],
          checkResults: [],
        },
      }) + "\n"
    );

    const run = findRunById(runsDir, runId);
    expect(run).not.toBeNull();
    expect(JSON.stringify(run)).not.toContain(secret);
    expect(JSON.stringify(run)).toContain("[REDACTED]");

    const result = captureEvalCase({
      runId,
      projectRoot: root,
      caseId: "secret-capture",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const raw = readFileSync(result.casePath, "utf-8");
    expect(raw).not.toContain(secret);
    expect(raw).toContain("[REDACTED]");
  });
});
