#!/usr/bin/env npx tsx
/**
 * E2E tests for the pi-harness init command.
 *
 * Tests:
 * (a) Init on Node.js fixture repo
 * (b) Init on Next.js fixture repo
 * (c) Init on Rails fixture repo
 * (d) Resulting harness.json loads with config loader
 * (e) Force overwrite works
 * (f) Pack override works
 */

import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { loadConfig } from "../src/config/loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const FIXTURES_DIR = join(REPO_ROOT, "e2e", "fixtures");

interface TestResult {
  name: string;
  passed: boolean;
  output: string;
  error?: string;
}

const results: TestResult[] = [];

function createFixtureDir(name: string): string {
  const dir = join(FIXTURES_DIR, name);
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true });
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupFixtures(): void {
  if (existsSync(FIXTURES_DIR)) {
    rmSync(FIXTURES_DIR, { recursive: true, force: true });
  }
}

async function runInit(cwd: string, args: string[] = []): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const proc = spawn("npx", ["tsx", join(REPO_ROOT, "src", "cli", "init.ts"), "init", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout?.on("data", (data) => { stdout += data; });
    proc.stderr?.on("data", (data) => { stderr += data; });

    const timeout = setTimeout(() => {
      proc.kill("SIGTERM");
      resolve({ stdout, stderr, code: -1 });
    }, 30000);

    proc.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ stdout, stderr, code: code ?? 0 });
    });
  });
}

function createNodeFixture(): string {
  const dir = createFixtureDir("node-app");
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "node-fixture",
    type: "module",
    scripts: {
      test: "vitest run",
      lint: "eslint .",
      typecheck: "tsc --noEmit",
    },
    devDependencies: {
      typescript: "^5.0.0",
      vitest: "^2.0.0",
      eslint: "^9.0.0",
    },
  }, null, 2));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "index.ts"), "export const main = () => 'hello';");
  return dir;
}

function createNextFixture(): string {
  const dir = createFixtureDir("next-app");
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "next-fixture",
    type: "module",
    scripts: {
      dev: "next dev",
      build: "next build",
      test: "vitest run",
      lint: "next lint",
      typecheck: "tsc --noEmit",
    },
    dependencies: {
      next: "^14.0.0",
      react: "^18.0.0",
      "react-dom": "^18.0.0",
    },
    devDependencies: {
      typescript: "^5.0.0",
      vitest: "^2.0.0",
      "@prisma/client": "^5.0.0",
    },
  }, null, 2));
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app", "page.tsx"), "export default function Home() { return <h1>Hi</h1>; }");
  mkdirSync(join(dir, "components"), { recursive: true });
  writeFileSync(join(dir, "components", "Button.tsx"), "export const Button = () => <button>Click</button>;");
  return dir;
}

function createRailsFixture(): string {
  const dir = createFixtureDir("rails-app");
  writeFileSync(join(dir, "Gemfile"), `
source 'https://rubygems.org'

gem 'rails', '~> 7.0'
gem 'rspec-rails', group: [:development, :test]
gem 'rubocop', group: [:development]
`);
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "config", "application.rb"), `
require_relative 'boot'
require 'rails/all'

module RailsFixture
  class Application < Rails::Application
    config.load_defaults 7.0
  end
end
`);
  mkdirSync(join(dir, "app", "models"), { recursive: true });
  writeFileSync(join(dir, "app", "models", "user.rb"), "class User < ApplicationRecord; end");
  return dir;
}

function createFreshRailsFixture(): string {
  const dir = createFixtureDir("fresh-rails-app");
  writeFileSync(join(dir, "Gemfile"), `
source 'https://rubygems.org'

gem 'rails', '~> 8.0'
gem 'rubocop-rails-omakase', require: false
`);
  mkdirSync(join(dir, "config"), { recursive: true });
  writeFileSync(join(dir, "config", "application.rb"), `
require_relative 'boot'
require 'rails/all'

module FreshRailsApp
  class Application < Rails::Application
    config.load_defaults 8.0
  end
end
`);
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "rails"), "#!/usr/bin/env ruby\n");
  writeFileSync(join(dir, "bin", "rubocop"), "#!/usr/bin/env ruby\n");
  mkdirSync(join(dir, "test", "models"), { recursive: true });
  mkdirSync(join(dir, "test", "controllers"), { recursive: true });
  mkdirSync(join(dir, "test", "integration"), { recursive: true });
  mkdirSync(join(dir, "test", "jobs"), { recursive: true });
  mkdirSync(join(dir, "test", "lib"), { recursive: true });
  mkdirSync(join(dir, "app", "models"), { recursive: true });
  writeFileSync(join(dir, "app", "models", "user.rb"), "class User < ApplicationRecord; end");
  return dir;
}

async function testNodeInit(): Promise<TestResult> {
  const name = "(a) Init on Node.js fixture repo";
  const dir = createNodeFixture();

  try {
    const result = await runInit(dir);

    if (result.code !== 0) {
      return { name, passed: false, output: `Exit code ${result.code}`, error: result.stderr };
    }

    const harnessExists = existsSync(join(dir, ".pi", "harness.json"));
    const agentsExists = existsSync(join(dir, "AGENTS.md"));
    const planDirExists = existsSync(join(dir, "docs", "plans"));

    if (harnessExists && agentsExists && planDirExists) {
      const config = JSON.parse(readFileSync(join(dir, ".pi", "harness.json"), "utf-8"));
      return {
        name,
        passed: true,
        output: `Created harness.json (${config.components.length} components), AGENTS.md, docs/plans/`,
      };
    }

    return {
      name,
      passed: false,
      output: `harnessExists=${harnessExists}, agentsExists=${agentsExists}, planDirExists=${planDirExists}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testNextInit(): Promise<TestResult> {
  const name = "(b) Init on Next.js fixture repo";
  const dir = createNextFixture();

  try {
    const result = await runInit(dir);

    if (result.code !== 0) {
      return { name, passed: false, output: `Exit code ${result.code}`, error: result.stderr };
    }

    const harnessPath = join(dir, ".pi", "harness.json");
    const agentsPath = join(dir, "AGENTS.md");

    if (!existsSync(harnessPath) || !existsSync(agentsPath)) {
      return { name, passed: false, output: "Missing files" };
    }

    const config = JSON.parse(readFileSync(harnessPath, "utf-8"));
    const hasAppComponent = config.components.some((c: { name: string }) => c.name === "app");
    const hasUiComponent = config.components.some((c: { name: string }) => c.name === "ui");
    const hasNextConfigProtected = config.protectedPaths.some((p: string) => p.includes("next.config"));

    const agents = readFileSync(agentsPath, "utf-8");
    const hasNextContent = agents.includes("Next.js") || agents.includes("React");

    if (hasAppComponent && hasUiComponent && hasNextConfigProtected && hasNextContent) {
      return {
        name,
        passed: true,
        output: `Created Next.js config with ${config.components.length} components, protected paths include next.config`,
      };
    }

    return {
      name,
      passed: false,
      output: `hasAppComponent=${hasAppComponent}, hasUiComponent=${hasUiComponent}, hasNextConfigProtected=${hasNextConfigProtected}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testRailsInit(): Promise<TestResult> {
  const name = "(c) Init on Rails fixture repo";
  const dir = createRailsFixture();

  try {
    const result = await runInit(dir);

    if (result.code !== 0) {
      return { name, passed: false, output: `Exit code ${result.code}`, error: result.stderr };
    }

    const harnessPath = join(dir, ".pi", "harness.json");
    const agentsPath = join(dir, "AGENTS.md");

    if (!existsSync(harnessPath) || !existsSync(agentsPath)) {
      return { name, passed: false, output: "Missing files" };
    }

    const config = JSON.parse(readFileSync(harnessPath, "utf-8"));
    const hasModelsComponent = config.components.some((c: { name: string }) => c.name === "models");
    const hasSchemaProtected = config.protectedPaths.includes("db/schema.rb");
    const hasMasterKeyProtected = config.protectedPaths.includes("config/master.key");

    const agents = readFileSync(agentsPath, "utf-8");
    const hasRailsContent = agents.includes("Rails") || agents.includes("Ruby");

    if (hasModelsComponent && hasSchemaProtected && hasMasterKeyProtected && hasRailsContent) {
      return {
        name,
        passed: true,
        output: `Created Rails config with ${config.components.length} components, schema.rb and master.key protected`,
      };
    }

    return {
      name,
      passed: false,
      output: `hasModelsComponent=${hasModelsComponent}, hasSchemaProtected=${hasSchemaProtected}, hasMasterKeyProtected=${hasMasterKeyProtected}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testFreshRailsInit(): Promise<TestResult> {
  const name = "(c2) Init on fresh Rails 8 fixture (minitest + bin/rubocop)";
  const dir = createFreshRailsFixture();

  try {
    const result = await runInit(dir);

    if (result.code !== 0) {
      return { name, passed: false, output: `Exit code ${result.code}`, error: result.stderr };
    }

    const harnessPath = join(dir, ".pi", "harness.json");
    if (!existsSync(harnessPath)) {
      return { name, passed: false, output: "Missing harness.json" };
    }

    const config = JSON.parse(readFileSync(harnessPath, "utf-8"));

    const models = config.components.find((c: { name: string }) => c.name === "models");
    const controllers = config.components.find((c: { name: string }) => c.name === "controllers");
    const services = config.components.find((c: { name: string }) => c.name === "services");
    const lib = config.components.find((c: { name: string }) => c.name === "lib");

    const checks: string[] = [];

    if (models?.test?.command !== "bin/rails test test/models") {
      checks.push(`models.test.command: expected "bin/rails test test/models", got "${models?.test?.command}"`);
    }
    if (models?.lint?.command !== "bin/rubocop app/models") {
      checks.push(`models.lint.command: expected "bin/rubocop app/models", got "${models?.lint?.command}"`);
    }
    if (controllers?.test?.command !== "bin/rails test test/controllers test/integration") {
      checks.push(`controllers.test.command: expected "bin/rails test test/controllers test/integration", got "${controllers?.test?.command}"`);
    }
    if (services?.test?.command !== "bin/rails test test/jobs") {
      checks.push(`services.test.command: expected "bin/rails test test/jobs", got "${services?.test?.command}"`);
    }
    if (lib?.test?.command !== "bin/rails test test/lib") {
      checks.push(`lib.test.command: expected "bin/rails test test/lib", got "${lib?.test?.command}"`);
    }

    if (checks.length === 0) {
      return {
        name,
        passed: true,
        output: `Fresh Rails 8 config: minitest commands use bin/rails test test/<component>, lint uses bin/rubocop`,
      };
    }

    return { name, passed: false, output: checks.join("; ") };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testConfigLoaderIntegration(): Promise<TestResult> {
  const name = "(d) Resulting harness.json loads with config loader";

  try {
    const fixtures = [
      { name: "node", create: createNodeFixture },
      { name: "next", create: createNextFixture },
      { name: "rails", create: createRailsFixture },
    ];

    const failures: string[] = [];

    for (const fixture of fixtures) {
      const dir = fixture.create();
      await runInit(dir);

      const result = loadConfig(dir);
      if (!result.success) {
        failures.push(`${fixture.name}: ${result.error}`);
      }
    }

    if (failures.length === 0) {
      return { name, passed: true, output: "All 3 fixtures load successfully with config loader" };
    }

    return { name, passed: false, output: failures.join("; ") };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testForceOverwrite(): Promise<TestResult> {
  const name = "(e) Force overwrite works";
  const dir = createNodeFixture();

  try {
    await runInit(dir);

    const originalConfig = readFileSync(join(dir, ".pi", "harness.json"), "utf-8");

    const secondResult = await runInit(dir);
    if (secondResult.code === 0) {
      return { name, passed: false, output: "Should have failed without --force" };
    }

    const forceResult = await runInit(dir, ["--force"]);
    if (forceResult.code !== 0) {
      return { name, passed: false, output: `Force failed: ${forceResult.stderr}` };
    }

    const newConfig = readFileSync(join(dir, ".pi", "harness.json"), "utf-8");

    return {
      name,
      passed: true,
      output: `First run succeeded, second without --force failed, --force succeeded`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function testPackOverride(): Promise<TestResult> {
  const name = "(f) Pack override works";
  const dir = createNodeFixture();

  try {
    const result = await runInit(dir, ["--pack", "next"]);

    if (result.code !== 0) {
      return { name, passed: false, output: `Exit code ${result.code}`, error: result.stderr };
    }

    const config = JSON.parse(readFileSync(join(dir, ".pi", "harness.json"), "utf-8"));
    const hasUiComponent = config.components.some((c: { name: string }) => c.name === "ui");
    const hasNextConfigProtected = config.protectedPaths.some((p: string) => p.includes("next.config"));

    if (hasUiComponent && hasNextConfigProtected) {
      return {
        name,
        passed: true,
        output: "Node.js repo initialized with Next.js pack",
      };
    }

    return {
      name,
      passed: false,
      output: `hasUiComponent=${hasUiComponent}, hasNextConfigProtected=${hasNextConfigProtected}`,
    };
  } catch (err) {
    return { name, passed: false, output: "", error: String(err) };
  }
}

async function main(): Promise<void> {
  console.log("=== Pi Harness Init E2E Tests ===\n");

  mkdirSync(FIXTURES_DIR, { recursive: true });
  // process.exit() below skips the finally block, so also clean up on exit
  process.once("exit", cleanupFixtures);

  try {
    results.push(await testNodeInit());
    results.push(await testNextInit());
    results.push(await testRailsInit());
    results.push(await testFreshRailsInit());
    results.push(await testConfigLoaderIntegration());
    results.push(await testForceOverwrite());
    results.push(await testPackOverride());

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
      join(REPO_ROOT, "e2e", "init-results.json"),
      JSON.stringify(results, null, 2)
    );
    console.log("Results written to e2e/init-results.json");

    process.exit(failed > 0 ? 1 : 0);
  } finally {
    cleanupFixtures();
  }
}

main().catch((err) => {
  console.error("Init E2E test runner failed:", err);
  cleanupFixtures();
  process.exit(1);
});
