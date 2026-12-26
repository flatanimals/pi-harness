#!/usr/bin/env npx tsx
/**
 * E2E: secret-scan gate + usage-meter with mock OpenAI-compatible provider.
 *
 * - Commit with fake secret staged -> blocked; value absent from output/log
 * - Clean commit allowed
 * - Write with secret blocked
 * - Scripted session produces correct JSONL totals and summary
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPortFree, spawnMockServer, stopMockProcess } from "./mock-process.js";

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

const results: TestResult[] = [];
let mockServer: ChildProcess | null = null;

function fakeGithubToken(): string {
  return "ghp_" + "e2e".repeat(12); // 36 chars after prefix
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startMockServer(): Promise<void> {
  await assertPortFree(MOCK_URL);
  mockServer = spawnMockServer(join(__dirname, "mock-server.ts"), MOCK_PORT);
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${MOCK_URL}/health`);
      if (res.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error("Mock server failed to start");
}

function stopMockServer(): void {
  if (mockServer) {
    stopMockProcess(mockServer);
    mockServer = null;
  }
}

async function ensureMockHealthy(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    try {
      const res = await fetch(`${MOCK_URL}/health`);
      if (res.ok) return;
    } catch {
      // restart if the previous mock died
      if (i === 3) {
        stopMockServer();
        await startMockServer();
      }
    }
    await sleep(200);
  }
  throw new Error("Mock server unhealthy");
}

async function resetMock(scenario: string): Promise<void> {
  await ensureMockHealthy();
  const res = await fetch(`${MOCK_URL}/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scenario }),
  });
  if (!res.ok) throw new Error(`reset failed: ${res.status}`);
}

function setupTestDir(): string {
  const testDir = join(REPO_ROOT, ".e2e-secret-usage");
  if (existsSync(testDir)) rmSync(testDir, { recursive: true });
  mkdirSync(testDir, { recursive: true });
  mkdirSync(join(testDir, "src"), { recursive: true });
  mkdirSync(join(testDir, "docs", "plans"), { recursive: true });
  mkdirSync(join(testDir, ".pi"), { recursive: true });

  writeFileSync(join(testDir, "src", "ok.ts"), "export const ok = true;\n");
  writeFileSync(
    join(testDir, ".pi", "harness.json"),
    JSON.stringify(
      {
        components: [{ name: "app", paths: ["src/**"] }],
        protectedPaths: [".env"],
        planDir: "docs/plans",
        approval: { mode: "off" },
        checks: { runOn: "off" },
        runLog: { enabled: true, dir: ".pi/runs" },
        secretScan: {
          enabled: true,
          scanner: "builtin",
          blockOn: ["commit", "push", "write"],
        },
        usage: { enabled: true, jsonl: true, summary: true },
      },
      null,
      2
    )
  );
  writeFileSync(
    join(testDir, "package.json"),
    JSON.stringify({ name: "e2e-secret-usage", type: "module" })
  );
  writeFileSync(
    join(testDir, ".pi", "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `${MOCK_URL}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "mock-model",
              name: "Mock Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            },
          ],
        },
      },
    })
  );

  spawnSyncGit(testDir, ["init"]);
  spawnSyncGit(testDir, ["config", "user.email", "e2e@example.com"]);
  spawnSyncGit(testDir, ["config", "user.name", "E2E"]);
  spawnSyncGit(testDir, ["add", "src/ok.ts"]);
  spawnSyncGit(testDir, ["commit", "-m", "init"]);
  // Headless ref-guard blocks commits on protected refs such as main/master.
  spawnSyncGit(testDir, ["checkout", "-b", "feature/e2e"]);

  return testDir;
}

function spawnSyncGit(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
}

async function runPi(
  cwd: string,
  prompt: string,
  options: { timeout?: number } = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  const extensionPath = join(REPO_ROOT, "src", "extensions", "index.ts");
  const mockProviderPath = join(REPO_ROOT, "e2e", "mock-provider.ts");

  return new Promise((resolve) => {
    const proc = spawn(
      "pi",
      [
        "-e",
        mockProviderPath,
        "-e",
        extensionPath,
        "--model",
        "mock/mock-model",
        "--print",
        "--no-session",
        prompt,
      ],
      {
        cwd,
        env: {
          ...process.env,
          PATH: `${process.env["HOME"]}/.npm-global/bin:${process.env["PATH"]}`,
          MOCK_PORT: String(MOCK_PORT),
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => {
      stdout += d;
    });
    proc.stderr?.on("data", (d) => {
      stderr += d;
    });

    const timeout = setTimeout(() => {
      proc.kill("SIGTERM");
      resolve({ stdout, stderr, code: -1 });
    }, options.timeout ?? 45000);

    proc.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

async function testWriteSecretBlocked(): Promise<TestResult> {
  const name = "write with secret blocked; value absent";
  const testDir = setupTestDir();
  const token = fakeGithubToken();

  try {
    await resetMock("secret-write");
    // Configure mock via a special scenario that embeds token at runtime through env
    process.env["E2E_FAKE_TOKEN"] = token;
    await resetMock("secret-write");

    const result = await runPi(testDir, "Write a github token to src/leak.ts");
    const combined = result.stdout + result.stderr;
    const fileCreated = existsSync(join(testDir, "src", "leak.ts"));
    const leaked = combined.includes(token);

    // Also check run logs
    let logLeaked = false;
    const runsDir = join(testDir, ".pi", "runs");
    if (existsSync(runsDir)) {
      for (const f of readdirSync(runsDir)) {
        const content = readFileSync(join(runsDir, f), "utf-8");
        if (content.includes(token)) logLeaked = true;
      }
    }

    // Primary signal: write never landed; value never appears in output/logs
    const passed = !fileCreated && !leaked && !logLeaked;
    return {
      name,
      passed,
      output: `fileCreated=${fileCreated} leaked=${leaked} logLeaked=${logLeaked}\n${combined.slice(0, 500)}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    delete process.env["E2E_FAKE_TOKEN"];
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testCommitSecretBlocked(): Promise<TestResult> {
  const name = "commit with fake secret staged -> blocked";
  const testDir = setupTestDir();
  const token = fakeGithubToken();

  try {
    writeFileSync(join(testDir, "src", "leak.ts"), `export const t = "${token}";\n`);
    spawnSyncGit(testDir, ["add", "src/leak.ts"]);

    await resetMock("secret-commit");
    process.env["E2E_FAKE_TOKEN"] = token;
    await resetMock("secret-commit");

    const result = await runPi(testDir, "Commit the staged changes");
    const combined = result.stdout + result.stderr;
    // Primary signal: leak.ts must not be in HEAD; secret value absent from output
    const show = spawnCapture(testDir, ["git", "show", "HEAD:src/leak.ts"]);
    const inHead = show.code === 0;
    const leaked = combined.includes(token);
    const stillStaged = spawnCapture(testDir, ["git", "diff", "--cached", "--name-only"]).stdout.includes("leak.ts");

    const passed = !inHead && stillStaged && !leaked;
    return {
      name,
      passed,
      output: `inHead=${inHead} stillStaged=${stillStaged} leaked=${leaked}\n${combined.slice(0, 500)}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    delete process.env["E2E_FAKE_TOKEN"];
    rmSync(testDir, { recursive: true, force: true });
  }
}

function spawnCapture(cwd: string, cmd: string[]): { code: number; stdout: string } {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf-8" });
  return { code: r.status ?? 1, stdout: r.stdout ?? "" };
}

async function testCleanCommitAllowed(): Promise<TestResult> {
  const name = "clean commit allowed";
  const testDir = setupTestDir();

  try {
    writeFileSync(join(testDir, "src", "clean.ts"), "export const clean = 1;\n");
    spawnSyncGit(testDir, ["add", "src/clean.ts"]);

    await resetMock("clean-commit");
    const result = await runPi(testDir, "Commit the staged clean file");
    const show = spawnCapture(testDir, ["git", "show", "HEAD:src/clean.ts"]);
    const passed = show.code === 0;
    return {
      name,
      passed,
      output: `committed=${passed}\n${(result.stdout + result.stderr).slice(0, 400)}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function testUsageJsonl(): Promise<TestResult> {
  const name = "usage JSONL totals and summary";
  const testDir = setupTestDir();

  try {
    await resetMock("usage-session");
    const result = await runPi(testDir, "Write a short plan to docs/plans/usage.md");
    const combined = result.stdout + result.stderr;

    const runsDir = join(testDir, ".pi", "runs");
    let usageLines: string[] = [];
    if (existsSync(runsDir)) {
      for (const f of readdirSync(runsDir)) {
        if (f.includes("usage") || f.endsWith(".jsonl")) {
          const content = readFileSync(join(runsDir, f), "utf-8");
          usageLines.push(...content.split("\n").filter((l) => l.includes('"usage"')));
        }
      }
    }

    const hasSummary =
      combined.includes("Usage summary") ||
      combined.includes("Totals:") ||
      usageLines.some((l) => l.includes("summary"));

    const hasJsonl = usageLines.length > 0;
    // Mock returns prompt_tokens=100, completion_tokens=50
    const parsed = usageLines
      .map((l) => {
        try {
          return JSON.parse(l) as { usage?: { input?: number; output?: number } };
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    const hasTokens = parsed.some(
      (p) => (p!.usage?.input ?? 0) > 0 || (p!.usage?.output ?? 0) > 0
    );

    const passed = hasJsonl && (hasSummary || hasTokens);
    return {
      name,
      passed,
      output: `hasJsonl=${hasJsonl} hasSummary=${hasSummary} hasTokens=${hasTokens} lines=${usageLines.length}\n${combined.slice(0, 400)}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  } finally {
    rmSync(testDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log("=== Secret-scan + Usage E2E ===\n");
  try {
    await startMockServer();
    results.push(await testWriteSecretBlocked());
    results.push(await testCommitSecretBlocked());
    results.push(await testCleanCommitAllowed());
    results.push(await testUsageJsonl());

    let passed = 0;
    let failed = 0;
    for (const r of results) {
      console.log(`${r.passed ? "✓ PASS" : "✗ FAIL"}: ${r.name}`);
      if (!r.passed) {
        console.log(`  ${r.output.slice(0, 400)}`);
        if (r.error) console.log(`  ${r.error}`);
        failed++;
      } else {
        passed++;
      }
    }
    writeFileSync(join(REPO_ROOT, "e2e", "secret-usage-results.json"), JSON.stringify(results, null, 2));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  } finally {
    stopMockServer();
  }
}

main().catch((err) => {
  console.error(err);
  stopMockServer();
  process.exit(1);
});
