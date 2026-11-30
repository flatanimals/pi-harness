#!/usr/bin/env node
/**
 * pi-harness init command
 *
 * Usage:
 *   npx pi-harness init [--pack <node|next|rails>] [--yes] [--force] [--dir <path>]
 *
 * Detects the stack from project files and scaffolds:
 * - .pi/harness.json (validated against schema)
 * - AGENTS.md (from template + pack fragment)
 * - docs/plans/ directory
 * - Any pack-specific prompts/skills
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../config/validator.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

type PackName = "node" | "next" | "rails";

interface InitOptions {
  pack?: PackName;
  yes: boolean;
  force: boolean;
  dir: string;
}

interface DetectionResult {
  pack: PackName;
  reason: string;
  details: Record<string, unknown>;
}

export function detectStack(targetDir: string): DetectionResult | null {
  const packageJsonPath = join(targetDir, "package.json");
  const gemfilePath = join(targetDir, "Gemfile");
  const railsAppPath = join(targetDir, "config", "application.rb");

  if (existsSync(gemfilePath) && existsSync(railsAppPath)) {
    const gemfileContent = readFileSync(gemfilePath, "utf-8");
    const hasRspec = gemfileContent.includes("rspec-rails");
    return {
      pack: "rails",
      reason: "Detected Gemfile + config/application.rb",
      details: { testRunner: hasRspec ? "rspec" : "minitest" },
    };
  }

  if (existsSync(packageJsonPath)) {
    const pkgContent = readFileSync(packageJsonPath, "utf-8");
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(pkgContent) as Record<string, unknown>;
    } catch {
      return null;
    }

    const deps = {
      ...(pkg["dependencies"] as Record<string, string> ?? {}),
      ...(pkg["devDependencies"] as Record<string, string> ?? {}),
    };

    if ("next" in deps) {
      const hasVitest = "vitest" in deps;
      const hasJest = "jest" in deps;
      const hasPlaywright = "@playwright/test" in deps;
      const hasPrisma = "prisma" in deps || "@prisma/client" in deps;
      const hasDrizzle = "drizzle-orm" in deps;
      return {
        pack: "next",
        reason: "Detected package.json with next dependency",
        details: {
          testRunner: hasVitest ? "vitest" : hasJest ? "jest" : "npm test",
          e2e: hasPlaywright ? "playwright" : null,
          orm: hasPrisma ? "prisma" : hasDrizzle ? "drizzle" : null,
        },
      };
    }

    const hasVitest = "vitest" in deps;
    const hasJest = "jest" in deps;
    const hasTypeScript = "typescript" in deps;
    return {
      pack: "node",
      reason: "Detected package.json",
      details: {
        testRunner: hasVitest ? "vitest" : hasJest ? "jest" : "npm test",
        hasTypeScript,
      },
    };
  }

  return null;
}

function loadPackConfig(packName: PackName): Record<string, unknown> {
  const packPath = join(REPO_ROOT, "packs", packName, "harness.json");
  if (!existsSync(packPath)) {
    throw new Error(`Pack "${packName}" not found at ${packPath}`);
  }
  const content = readFileSync(packPath, "utf-8");
  return JSON.parse(content) as Record<string, unknown>;
}

function loadPackFragment(packName: PackName): string {
  const fragmentPath = join(REPO_ROOT, "packs", packName, "AGENTS.fragment.md");
  if (!existsSync(fragmentPath)) {
    return "";
  }
  return readFileSync(fragmentPath, "utf-8");
}

function loadBaseTemplate(): string {
  const templatePath = join(REPO_ROOT, "templates", "AGENTS.md");
  return readFileSync(templatePath, "utf-8");
}

function customizeHarnessConfig(
  baseConfig: Record<string, unknown>,
  detection: DetectionResult,
  targetDir: string
): Record<string, unknown> {
  const config = JSON.parse(JSON.stringify(baseConfig)) as Record<string, unknown>;

  if (detection.pack === "node" || detection.pack === "next") {
    const pkgPath = join(targetDir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as Record<string, unknown>;
        const scripts = pkg["scripts"] as Record<string, string> ?? {};

        const components = config["components"] as Array<Record<string, unknown>> ?? [];
        for (const comp of components) {
          if (!scripts["lint"]) {
            delete comp["lint"];
          }
          if (!scripts["typecheck"] && detection.pack === "node") {
            const deps = {
              ...(pkg["dependencies"] as Record<string, string> ?? {}),
              ...(pkg["devDependencies"] as Record<string, string> ?? {}),
            };
            if (!("typescript" in deps)) {
              delete comp["typecheck"];
            }
          }
        }
      } catch {}
    }
  }

  if (detection.pack === "rails") {
    const gemfilePath = join(targetDir, "Gemfile");
    if (existsSync(gemfilePath)) {
      const gemfile = readFileSync(gemfilePath, "utf-8");
      const hasRspec = gemfile.includes("rspec-rails");
      const hasRubocop = gemfile.includes("rubocop");

      const components = config["components"] as Array<Record<string, unknown>> ?? [];
      for (const comp of components) {
        if (!hasRspec) {
          const test = comp["test"] as Record<string, unknown> | undefined;
          if (test?.["command"]) {
            test["command"] = (test["command"] as string).replace(/bundle exec rspec.*/, "bundle exec rake test");
          }
        }
        if (!hasRubocop) {
          delete comp["lint"];
        }
      }
    }
  }

  return config;
}

function customizeAgentsMd(baseTemplate: string, fragment: string, projectName: string): string {
  let content = baseTemplate
    .replace(/\[Project Name\]/g, projectName)
    .replace(/\[One paragraph describing the project.*?\]/g, "(TODO: Describe your project)")
    .replace(/\[List the commands.*?\]/g, "(See harness.json for commands)")
    .replace(/\[command to start the app\]/g, "npm start")
    .replace(/\[command to run tests\]/g, "npm test")
    .replace(/\[command to run linter\]/g, "npm run lint")
    .replace(/\[command to run type checker\]/g, "npm run typecheck")
    .replace(/\[Project-specific conventions.*?\]/g, "(TODO: Add your conventions)");

  if (fragment) {
    content += "\n" + fragment;
  }

  return content;
}

interface ScaffoldResult {
  filesWritten: string[];
  filesSkipped: string[];
  errors: string[];
}

export function scaffold(targetDir: string, options: InitOptions): ScaffoldResult {
  const result: ScaffoldResult = {
    filesWritten: [],
    filesSkipped: [],
    errors: [],
  };

  let detection: DetectionResult | null = null;
  let packName: PackName;

  if (options.pack) {
    packName = options.pack;
    detection = detectStack(targetDir);
  } else {
    detection = detectStack(targetDir);
    if (!detection) {
      result.errors.push(
        "Could not detect project stack. Use --pack <node|next|rails> to specify."
      );
      return result;
    }
    packName = detection.pack;
  }

  const piDir = join(targetDir, ".pi");
  const harnessPath = join(piDir, "harness.json");
  const agentsPath = join(targetDir, "AGENTS.md");
  const planDir = join(targetDir, "docs", "plans");

  if (!options.force) {
    if (existsSync(harnessPath)) {
      result.filesSkipped.push(harnessPath);
      result.errors.push(
        `.pi/harness.json already exists. Use --force to overwrite.`
      );
    }
    if (existsSync(agentsPath)) {
      result.filesSkipped.push(agentsPath);
      result.errors.push(
        `AGENTS.md already exists. Use --force to overwrite.`
      );
    }
    if (result.errors.length > 0) {
      return result;
    }
  }

  let harnessConfig: Record<string, unknown>;
  try {
    harnessConfig = loadPackConfig(packName);
    if (detection) {
      harnessConfig = customizeHarnessConfig(harnessConfig, detection, targetDir);
    }
  } catch (err) {
    result.errors.push(`Failed to load pack config: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }

  const validation = validateConfig(harnessConfig);
  if (!validation.valid) {
    result.errors.push(
      `Invalid harness.json configuration:\n` +
      validation.errors.map((e) => `  - ${e.path}: ${e.message}`).join("\n")
    );
    return result;
  }

  mkdirSync(piDir, { recursive: true });
  writeFileSync(harnessPath, JSON.stringify(harnessConfig, null, 2) + "\n");
  result.filesWritten.push(harnessPath);

  const baseTemplate = loadBaseTemplate();
  const fragment = loadPackFragment(packName);
  const projectName = getProjectName(targetDir);
  const agentsContent = customizeAgentsMd(baseTemplate, fragment, projectName);
  writeFileSync(agentsPath, agentsContent);
  result.filesWritten.push(agentsPath);

  mkdirSync(planDir, { recursive: true });
  result.filesWritten.push(planDir);

  const planTemplateSrc = join(REPO_ROOT, "templates", "plan-document.md");
  const planTemplateDst = join(planDir, "000-template.md");
  if (existsSync(planTemplateSrc) && (!existsSync(planTemplateDst) || options.force)) {
    copyFileSync(planTemplateSrc, planTemplateDst);
    result.filesWritten.push(planTemplateDst);
  }

  return result;
}

function getProjectName(targetDir: string): string {
  const pkgPath = join(targetDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as Record<string, unknown>;
      if (typeof pkg["name"] === "string") {
        return pkg["name"];
      }
    } catch {}
  }

  const gemfilePath = join(targetDir, "Gemfile");
  if (existsSync(gemfilePath)) {
    const appRbPath = join(targetDir, "config", "application.rb");
    if (existsSync(appRbPath)) {
      const content = readFileSync(appRbPath, "utf-8");
      const match = content.match(/module\s+(\w+)/);
      if (match) {
        return match[1]!;
      }
    }
  }

  return resolve(targetDir).split("/").pop() ?? "Project";
}

function parseArgs(args: string[]): InitOptions {
  const options: InitOptions = {
    yes: false,
    force: false,
    dir: process.cwd(),
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--pack" || arg === "-p") {
      const value = args[++i];
      if (value === "node" || value === "next" || value === "rails") {
        options.pack = value;
      } else {
        console.error(`Invalid pack: ${value}. Must be one of: node, next, rails`);
        process.exit(1);
      }
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--dir" || arg === "-d") {
      options.dir = resolve(args[++i] ?? process.cwd());
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      options.dir = resolve(arg);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
pi-harness init - Initialize Pi harness configuration

Usage:
  npx pi-harness init [options] [directory]

Options:
  --pack, -p <name>   Stack pack: node, next, or rails (auto-detected if omitted)
  --yes, -y           Run non-interactively (no prompts)
  --force, -f         Overwrite existing files
  --dir, -d <path>    Target directory (default: current directory)
  --help, -h          Show this help

Examples:
  npx pi-harness init                    # Detect stack and scaffold in current dir
  npx pi-harness init --pack next        # Use Next.js pack
  npx pi-harness init --force ./my-app   # Force overwrite in ./my-app

After init, install the harness:
  pi install git:github.com/flatanimals/pi-harness

Then enable it in Pi:
  /trust
`);
}

export function run(args: string[]): void {
  const options = parseArgs(args);

  console.log(`\npi-harness init`);
  console.log(`Target: ${options.dir}\n`);

  if (!existsSync(options.dir)) {
    console.error(`Error: Directory does not exist: ${options.dir}`);
    process.exit(1);
  }

  const detection = detectStack(options.dir);
  if (!detection && !options.pack) {
    console.error("Error: Could not detect project stack.");
    console.error("Use --pack <node|next|rails> to specify.");
    process.exit(1);
  }

  const packName = options.pack ?? detection!.pack;
  console.log(`Detected stack: ${packName}`);
  if (detection) {
    console.log(`  Reason: ${detection.reason}`);
    console.log(`  Details: ${JSON.stringify(detection.details)}`);
  }
  console.log();

  const result = scaffold(options.dir, options);

  if (result.errors.length > 0) {
    console.error("Errors:");
    for (const error of result.errors) {
      console.error(`  - ${error}`);
    }
    process.exit(1);
  }

  console.log("Files written:");
  for (const file of result.filesWritten) {
    console.log(`  ✓ ${file}`);
  }

  if (result.filesSkipped.length > 0) {
    console.log("\nFiles skipped:");
    for (const file of result.filesSkipped) {
      console.log(`  - ${file}`);
    }
  }

  console.log(`
Next steps:
  1. Review and customize .pi/harness.json and AGENTS.md
  2. Install the harness: pi install git:github.com/flatanimals/pi-harness
  3. Enable in Pi: /trust
`);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("init.ts") || process.argv[1]?.endsWith("pi-harness")) {
  const args = process.argv.slice(2);
  if (args[0] === "init" || !args[0] || args[0].startsWith("-")) {
    if (args[0] === "init") {
      args.shift();
    }
    run(args);
  } else {
    console.error(`Unknown command: ${args[0]}`);
    console.error("Usage: npx pi-harness init [options]");
    process.exit(1);
  }
}
