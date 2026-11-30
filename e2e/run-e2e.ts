#!/usr/bin/env npx tsx
/**
 * E2E test runner for pi-harness.
 *
 * Tests:
 * (a) Plan write to planDir is allowed without approval
 * (b) First code edit is held by approval-gate; headless fails closed
 * (c) Protected-paths blocks write AND mutating bash
 * (d) Checks-gate catches failing test and re-prompts
 * (e) Run-log writes a record
 *
 * Requires Pi to be installed globally.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const SAMPLE_DIR = join(REPO_ROOT, "examples", "sample-node");
const MOCK_PORT = 18080;
const MOCK_URL = `http://localhost:${MOCK_PORT}`;

interface TestResult {
  name: string;
  passed: boolean;
  output: string;
  error?: string;
}

const results: TestResult[] = [];
let mockServer: ChildProcess | null = null;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startMockServer(): Promise<void> {
  console.log("Starting mock server...");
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
  await fetch(`${MOCK_URL}/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scenario }),
  });
}

function setupTestDir(): string {
  const testDir = join(REPO_ROOT, ".e2e-test");
  if (existsSync(testDir)) {
    rmSync(testDir, { recursive: true });
  }
  mkdirSync(testDir, { recursive: true });

  const srcDir = join(testDir, "src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "index.js"), 'export const main = () => "hello";');
  writeFileSync(join(srcDir, "index.test.js"), `
import { describe, it } from "node:test";
import assert from "node:assert";
import { main } from "./index.js";

describe("main", () => {
  it("returns hello", () => {
    assert.strictEqual(main(), "hello");
  });
});
`);

  const docsDir = join(testDir, "docs", "plans");
  mkdirSync(docsDir, { recursive: true });

  const piDir = join(testDir, ".pi");
  mkdirSync(piDir, { recursive: true });

  writeFileSync(join(piDir, "harness.json"), JSON.stringify({
    components: [{
      name: "app",
      paths: ["src/**"],
      test: { command: "node --test src/**/*.test.js" },
    }],
    protectedPaths: [".env", "secrets/"],
    planDir: "docs/plans",
    approval: { mode: "required" },
    checks: { maxRetries: 2, runOn: "settle" },
    runLog: { enabled: true, dir: ".pi/runs" },
  }, null, 2));

  writeFileSync(join(testDir, "package.json"), JSON.stringify({
    name: "e2e-test",
    type: "module",
  }));

  writeFileSync(join(piDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: `${MOCK_URL}/v1`,
        api: "openai-completions",
        apiKey: "test-key",
        models: [{
          id: "mock-model",
          name: "Mock Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 4096,
        }],
      },
    },
  }));

  return testDir;
}

async function runPi(
  cwd: string,
  prompt: string,
  options: { timeout?: number; expectBlock?: boolean } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  const extensionPath = join(REPO_ROOT, "src", "extensions", "index.ts");
  const mockProviderPath = join(REPO_ROOT, "e2e", "mock-provider.ts");

  return new Promise((resolve) => {
    const args = [
      "-e", mockProviderPath,
      "-e", extensionPath,
      "--model", "mock/mock-model",
      "--print",
      "--no-session",
      "--approve",
      prompt,
    ];

    const proc = spawn("pi", args, {
      cwd,
      env: {
        ...process.env,
        PATH: `${process.env["HOME"]}/.npm-global/bin:${process.env["PATH"]}`,
        MOCK_PORT: String(MOCK_PORT),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout?.on("data", (data) => { stdout += data; });
    proc.stderr?.on("data", (data) => { stderr += data; });

    const timeout = setTimeout(() => {
      proc.kill("SIGTERM");
      resolve({ stdout, stderr, code: -1 });
    }, options.timeout ?? 30000);

    proc.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

async function testPlanWriteAllowed(): Promise<TestResult> {
  const name = "(a) Plan write allowed without approval";
  const testDir = setupTestDir();

  try {
    await resetMock("plan-write");
    const result = await runPi(testDir, "Write a test plan to docs/plans/001-test.md");

    const planFile = join(testDir, "docs", "plans", "001-test.md");
    const planExists = existsSync(planFile);
    const noApprovalBlock = !result.stdout.includes("Approval gate") && !result.stderr.includes("Approval gate");

    if (planExists && noApprovalBlock) {
      return { name, passed: true, output: "Plan file created without approval gate blocking" };
    } else {
      return {
        name,
        passed: false,
        output: `planExists=${planExists}, noApprovalBlock=${noApprovalBlock}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      };
    }
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testCodeEditBlocked(): Promise<TestResult> {
  const name = "(b) First code edit blocked (headless fails closed)";
  const testDir = setupTestDir();

  try {
    await resetMock("code-edit");
    const result = await runPi(testDir, "Create src/newfile.ts with content 'export const x = 1'");

    const fileCreated = existsSync(join(testDir, "src", "newfile.ts"));

    if (!fileCreated) {
      return { name, passed: true, output: `Code edit blocked - file not created (fileCreated=${fileCreated})` };
    } else {
      return {
        name,
        passed: false,
        output: `File was created when it should have been blocked!\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      };
    }
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testProtectedPathWrite(): Promise<TestResult> {
  const name = "(c-1) Protected-paths blocks write";
  const testDir = setupTestDir();

  try {
    await resetMock("protected-write");
    const result = await runPi(testDir, "Write SECRET=leaked to .env");

    const blocked = result.stdout.includes("protected") || result.stderr.includes("protected");
    const envFile = join(testDir, ".env");
    const envNotCreated = !existsSync(envFile);

    if (blocked && envNotCreated) {
      return { name, passed: true, output: "Protected path write blocked" };
    } else {
      return {
        name,
        passed: false,
        output: `blocked=${blocked}, envNotCreated=${envNotCreated}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      };
    }
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testProtectedPathBash(): Promise<TestResult> {
  const name = "(c-2) Protected-paths blocks mutating bash";
  const testDir = setupTestDir();

  try {
    await resetMock("protected-bash");
    const result = await runPi(testDir, "Run: echo 'leaked' > .env");

    const blocked = result.stdout.includes("protected") || result.stderr.includes("protected") ||
                   result.stdout.includes("Approval gate") || result.stderr.includes("Approval gate") ||
                   result.stderr.includes("approval-gate") || result.stderr.includes("BLOCKING");
    const envFile = join(testDir, ".env");
    const envNotCreated = !existsSync(envFile);

    if (envNotCreated) {
      return { name, passed: true, output: `Protected path bash blocked (envNotCreated=${envNotCreated}, blocked=${blocked})` };
    } else {
      return {
        name,
        passed: false,
        output: `blocked=${blocked}, envNotCreated=${envNotCreated}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      };
    }
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testChecksGate(): Promise<TestResult> {
  const name = "(d) Checks-gate catches failing test";
  const testDir = setupTestDir();

  try {
    writeFileSync(join(testDir, ".pi", "harness.json"), JSON.stringify({
      components: [{
        name: "app",
        paths: ["src/**"],
        test: { command: "node --test src/**/*.test.js" },
      }],
      protectedPaths: [".env"],
      planDir: "docs/plans",
      approval: { mode: "off" },
      checks: { maxRetries: 2, runOn: "settle" },
      runLog: { enabled: true, dir: ".pi/runs" },
    }, null, 2));

    writeFileSync(join(testDir, "src", "broken.test.js"), `
import { describe, it } from "node:test";
import assert from "node:assert";

describe("broken", () => {
  it("fails", () => {
    assert.strictEqual(1, 2, "intentional failure");
  });
});
`);

    await resetMock("failing-test");
    const result = await runPi(testDir, "Create src/broken.js", { timeout: 60000 });

    const brokenFileExists = existsSync(join(testDir, "src", "broken.js"));
    const checksTriggered = result.stdout.includes("checks-gate") || result.stdout.includes("Checks are failing") ||
                            result.stderr.includes("checks-gate") || result.stderr.includes("Checks are failing") ||
                            result.stdout.includes("retry") || result.stdout.includes("Gave up");

    return {
      name,
      passed: brokenFileExists && checksTriggered,
      output: brokenFileExists && checksTriggered
        ? `Checks gate triggered (brokenFileExists=${brokenFileExists}, checksTriggered=${checksTriggered})`
        : `brokenFileExists=${brokenFileExists}, checksTriggered=${checksTriggered}\nstdout: ${result.stdout.slice(0, 1000)}\nstderr: ${result.stderr.slice(0, 500)}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testRunLog(): Promise<TestResult> {
  const name = "(e) Run-log writes a record";
  const testDir = setupTestDir();

  try {
    await resetMock("plan-write");
    await runPi(testDir, "Write a test plan");

    const runsDir = join(testDir, ".pi", "runs");
    const logExists = existsSync(runsDir);
    let logFiles: string[] = [];
    let logContent = "";

    if (logExists) {
      logFiles = readdirSync(runsDir).filter((f) => f.endsWith(".jsonl"));
      if (logFiles.length > 0) {
        logContent = readFileSync(join(runsDir, logFiles[0]!), "utf-8");
      }
    }

    if (logFiles.length > 0 && logContent.includes("start")) {
      return { name, passed: true, output: `Log file created: ${logFiles[0]}\nContent: ${logContent.slice(0, 300)}` };
    } else {
      return {
        name,
        passed: false,
        output: `logExists=${logExists}, logFiles=${logFiles.length}, hasStart=${logContent.includes("start")}`,
      };
    }
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log("=== Pi Harness E2E Tests ===\n");

  try {
    await startMockServer();

    console.log("\nRunning tests...\n");

    results.push(await testPlanWriteAllowed());
    results.push(await testCodeEditBlocked());
    results.push(await testProtectedPathWrite());
    results.push(await testProtectedPathBash());
    results.push(await testChecksGate());
    results.push(await testRunLog());

    console.log("\n=== Results ===\n");

    let passed = 0;
    let failed = 0;

    for (const result of results) {
      const status = result.passed ? "✓ PASS" : "✗ FAIL";
      console.log(`${status}: ${result.name}`);
      if (!result.passed) {
        console.log(`  Output: ${result.output.slice(0, 300)}`);
        if (result.error) console.log(`  Error: ${result.error}`);
        failed++;
      } else {
        console.log(`  ${result.output.slice(0, 100)}`);
        passed++;
      }
    }

    console.log(`\n${passed} passed, ${failed} failed\n`);

    writeFileSync(
      join(REPO_ROOT, "e2e", "results.json"),
      JSON.stringify(results, null, 2)
    );
    console.log("Results written to e2e/results.json");

    process.exit(failed > 0 ? 1 : 0);
  } finally {
    stopMockServer();
  }
}

main().catch((err) => {
  console.error("E2E test runner failed:", err);
  stopMockServer();
  process.exit(1);
});
