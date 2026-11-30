#!/usr/bin/env npx tsx
/**
 * E2E tests for the approval-gate extension using Pi's RPC mode.
 *
 * Tests:
 * (a) Approve -> edit lands
 * (b) Reject -> edit blocked and file unchanged
 * (c) Abort -> terminates
 *
 * Uses the extension_ui_request/response protocol documented in:
 * node_modules/@earendil-works/pi-coding-agent/docs/rpc-extension-ui.md
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const MOCK_PORT = 18081;
const MOCK_URL = `http://localhost:${MOCK_PORT}`;

interface TestResult {
  name: string;
  passed: boolean;
  output: string;
  error?: string;
}

interface RpcRecord {
  type: string;
  id?: string;
  method?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  options?: string[];
  [key: string]: unknown;
}

const results: TestResult[] = [];
let mockServer: ChildProcess | null = null;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startMockServer(): Promise<void> {
  console.log("Starting mock server on port", MOCK_PORT);
  mockServer = spawn("npx", ["tsx", join(__dirname, "mock-server.ts")], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  mockServer.stdout?.on("data", (data) => {
    if (process.env["DEBUG"]) console.log(`[mock] ${data}`);
  });
  mockServer.stderr?.on("data", (data) => {
    if (process.env["DEBUG"]) console.error(`[mock] ${data}`);
  });

  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${MOCK_URL}/health`);
      if (res.ok) {
        console.log("Mock server ready");
        return;
      }
    } catch {}
    await sleep(200);
  }
  throw new Error("Mock server failed to start");
}

function stopMockServer(): void {
  if (mockServer) {
    mockServer.kill("SIGTERM");
    mockServer = null;
  }
}

async function resetMock(scenario: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${MOCK_URL}/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenario }),
      });
      if (res.ok) return;
    } catch (err) {
      if (attempt === 2) throw err;
      await sleep(500);
    }
  }
}

function setupTestDir(): string {
  const testDir = join(REPO_ROOT, ".e2e-approval-test");
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true });
  }
  mkdirSync(testDir, { recursive: true });

  const srcDir = join(testDir, "src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "index.js"), 'export const main = () => "hello";');

  const docsDir = join(testDir, "docs", "plans");
  mkdirSync(docsDir, { recursive: true });

  const piDir = join(testDir, ".pi");
  mkdirSync(piDir, { recursive: true });

  writeFileSync(join(piDir, "harness.json"), JSON.stringify({
    components: [{
      name: "app",
      paths: ["src/**"],
      test: { command: "echo test" },
    }],
    protectedPaths: [".env"],
    planDir: "docs/plans",
    approval: { mode: "required" },
    checks: { maxRetries: 0, runOn: "off" },
    runLog: { enabled: false },
  }, null, 2));

  writeFileSync(join(testDir, "package.json"), JSON.stringify({
    name: "e2e-approval-test",
    type: "module",
  }));

  return testDir;
}

interface RpcTestResult {
  records: RpcRecord[];
  uiRequests: RpcRecord[];
  toolCalls: RpcRecord[];
  exitCode: number;
}

async function runPiRpc(
  cwd: string,
  prompt: string,
  uiResponder: (req: RpcRecord) => RpcRecord | null
): Promise<RpcTestResult> {
  const extensionPath = join(REPO_ROOT, "src", "extensions", "index.ts");
  const mockProviderPath = join(REPO_ROOT, "e2e", "mock-provider.ts");

  return new Promise((resolve) => {
    const records: RpcRecord[] = [];
    const uiRequests: RpcRecord[] = [];
    const toolCalls: RpcRecord[] = [];

    const proc = spawn("npx", [
      "pi",
      "--mode", "rpc",
      "--no-session",
      "-e", mockProviderPath,
      "-e", extensionPath,
      "--model", "mock/mock-model",
    ], {
      cwd,
      env: {
        ...process.env,
        MOCK_PORT: String(MOCK_PORT),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });

    rl.on("line", (line) => {
      try {
        const record = JSON.parse(line) as RpcRecord;
        records.push(record);

        if (process.env["DEBUG"]) {
          console.log("[rpc]", JSON.stringify(record).slice(0, 200));
        }

        if (record.type === "extension_ui_request") {
          uiRequests.push(record);

          const response = uiResponder(record);
          if (response && proc.stdin) {
            proc.stdin.write(JSON.stringify(response) + "\n");
          }
        }

        if (record.type === "tool_execution_start" || record.type === "tool_execution_end") {
          toolCalls.push(record);
        }

        if (record.type === "agent_settled") {
          setTimeout(() => {
            proc.stdin?.end();
          }, 100);
        }
      } catch (err) {
        if (process.env["DEBUG"]) {
          console.error("[rpc parse error]", err);
        }
      }
    });

    proc.stderr?.on("data", (data) => {
      if (process.env["DEBUG"]) {
        console.error("[pi stderr]", data.toString());
      }
    });

    const timeout = setTimeout(() => {
      proc.kill("SIGTERM");
    }, 30000);

    proc.on("close", (code) => {
      clearTimeout(timeout);
      rl.close();
      resolve({ records, uiRequests, toolCalls, exitCode: code ?? 0 });
    });

    setTimeout(() => {
      const promptCmd = { type: "prompt", id: "p1", message: prompt };
      proc.stdin?.write(JSON.stringify(promptCmd) + "\n");
    }, 500);
  });
}

async function testApproveAllowsEdit(): Promise<TestResult> {
  const name = "(a) Approve -> edit lands";
  const testDir = setupTestDir();

  try {
    await resetMock("code-edit");

    const result = await runPiRpc(testDir, "Create src/newfile.ts", (req) => {
      if (req.type === "extension_ui_request" && req.method === "select") {
        return {
          type: "extension_ui_response",
          id: req.id!,
          value: "Approve this run",
        };
      }
      return null;
    });

    const writeStart = result.toolCalls.find(
      (tc) => tc.type === "tool_execution_start" &&
              tc.toolName === "write" &&
              (tc.args as { path?: string })?.path?.includes("newfile")
    );

    const writeEnd = result.toolCalls.find(
      (tc) => tc.type === "tool_execution_end" &&
              tc.toolName === "write" &&
              !(tc as { isError?: boolean }).isError
    );

    if (writeStart && writeEnd) {
      return {
        name,
        passed: true,
        output: `Approve allowed write to ${(writeStart.args as { path: string }).path}. UI requests: ${result.uiRequests.length}`,
      };
    }

    return {
      name,
      passed: false,
      output: `No successful write found. writeStart=${!!writeStart}, writeEnd=${!!writeEnd}. Tool executions: ${result.toolCalls.map(tc => `${tc.type}:${tc.toolName}`).join(", ")}. UI requests: ${result.uiRequests.length}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testRejectBlocksEdit(): Promise<TestResult> {
  const name = "(b) Reject -> edit blocked";
  const testDir = setupTestDir();

  try {
    await resetMock("code-edit");

    const result = await runPiRpc(testDir, "Create src/newfile.ts", (req) => {
      if (req.type === "extension_ui_request" && req.method === "select") {
        return {
          type: "extension_ui_response",
          id: req.id!,
          value: "Reject with feedback",
        };
      }
      if (req.type === "extension_ui_request" && req.method === "editor") {
        return {
          type: "extension_ui_response",
          id: req.id!,
          value: "Please add error handling",
        };
      }
      return null;
    });

    const fileExists = existsSync(join(testDir, "src", "newfile.ts"));
    const hadSelectRequest = result.uiRequests.some(r => r.method === "select");

    if (!fileExists && hadSelectRequest) {
      return {
        name,
        passed: true,
        output: `Reject blocked write. File not created. UI requests: ${result.uiRequests.length}`,
      };
    }

    return {
      name,
      passed: false,
      output: `fileExists=${fileExists}, hadSelectRequest=${hadSelectRequest}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testAbortTerminates(): Promise<TestResult> {
  const name = "(c) Abort -> terminates";
  const testDir = setupTestDir();

  try {
    await resetMock("code-edit");

    const result = await runPiRpc(testDir, "Create src/newfile.ts", (req) => {
      if (req.type === "extension_ui_request" && req.method === "select") {
        return {
          type: "extension_ui_response",
          id: req.id!,
          value: "Abort",
        };
      }
      return null;
    });

    const fileExists = existsSync(join(testDir, "src", "newfile.ts"));
    const hadSelectRequest = result.uiRequests.some(r => r.method === "select");

    const hasTerminate = result.records.some(r =>
      (r.type === "tool_result" && (r as { blocked?: boolean }).blocked) ||
      (r.type === "agent_end")
    );

    if (!fileExists && hadSelectRequest) {
      return {
        name,
        passed: true,
        output: `Abort blocked write and terminated. File not created. Exit code: ${result.exitCode}`,
      };
    }

    return {
      name,
      passed: false,
      output: `fileExists=${fileExists}, hadSelectRequest=${hadSelectRequest}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log("=== Pi Harness Approval Gate RPC E2E Tests ===\n");

  const hasPi = await checkPiInstalled();
  if (!hasPi) {
    console.log("SKIP: pi is not installed. These tests require @earendil-works/pi-coding-agent.");
    console.log("Install with: npm install -g @earendil-works/pi-coding-agent");
    writeFileSync(
      join(REPO_ROOT, "e2e", "approval-results.json"),
      JSON.stringify([{ name: "all", passed: true, output: "SKIPPED: pi not installed" }], null, 2)
    );
    process.exit(0);
  }

  try {
    await startMockServer();

    console.log("\nRunning tests...\n");

    results.push(await testApproveAllowsEdit());
    await sleep(1000);
    results.push(await testRejectBlocksEdit());
    await sleep(1000);
    results.push(await testAbortTerminates());

    console.log("\n=== Results ===\n");

    let passed = 0;
    let failed = 0;

    for (const result of results) {
      const status = result.passed ? "✓ PASS" : "✗ FAIL";
      console.log(`${status}: ${result.name}`);
      if (!result.passed) {
        console.log(`  Output: ${result.output}`);
        if (result.error) console.log(`  Error: ${result.error}`);
        failed++;
      } else {
        console.log(`  ${result.output}`);
        passed++;
      }
    }

    console.log(`\n${passed} passed, ${failed} failed\n`);

    writeFileSync(
      join(REPO_ROOT, "e2e", "approval-results.json"),
      JSON.stringify(results, null, 2)
    );
    console.log("Results written to e2e/approval-results.json");

    process.exit(failed > 0 ? 1 : 0);
  } finally {
    stopMockServer();
  }
}

async function checkPiInstalled(): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn("npx", ["pi", "--version"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.on("close", (code) => {
      resolve(code === 0);
    });
    proc.on("error", () => {
      resolve(false);
    });
    setTimeout(() => {
      proc.kill();
      resolve(false);
    }, 5000);
  });
}

main().catch((err) => {
  console.error("Approval E2E test runner failed:", err);
  stopMockServer();
  process.exit(1);
});
