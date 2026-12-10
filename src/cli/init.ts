#!/usr/bin/env node
/**
 * pi-harness init command
 *
 * Usage:
 *   npx --yes --package github:flatanimals/pi-harness pi-harness init [--pack <node|next|react|rails>] [--yes] [--force] [--dir <path>] [--no-hooks]
 *
 * Detects the stack from project files and scaffolds:
 * - .pi/harness.json (validated against schema)
 * - AGENTS.md (from template + pack fragment)
 * - docs/plans/ directory
 * - Git pre-commit hook for secret-scan (unless --no-hooks)
 * - Any pack-specific prompts/skills
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../config/validator.js";
import { hookCanRunPiHarness, installPreCommitHook } from "./hooks.js";
import {
  buildReactConfig,
  detectOverlays,
  detectReact,
  hasReactDeps,
  type OverlayName,
  type Overlays,
  type ReactDetection,
} from "./frontend.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

type PackName = "node" | "next" | "react" | "rails";

interface InitOptions {
  pack?: PackName;
  yes: boolean;
  force: boolean;
  dir: string;
  /** When true, skip pre-commit hook install. Default false. */
  noHooks?: boolean;
  /** When true, write checks.strict: true (lint warnings fail the checks gate). Default false: the key is left out. */
  strict?: boolean;
}

interface RailsDetection {
  testRunner: "rspec" | "minitest";
  linter: "bin_rubocop" | "bundle_rubocop" | null;
  hasBinRails: boolean;
}

export interface NodeDetection {
  testRunner: "vitest" | "jest" | null;
  hasLintScript: boolean;
  hasTypecheckScript: boolean;
  hasTypeScript: boolean;
  hasTsConfig: boolean;
}

interface NextDetection extends NodeDetection {
  orm: "prisma" | "drizzle" | null;
  e2e: "playwright" | null;
}

interface DetectionResult {
  pack: PackName;
  reason: string;
  details: RailsDetection | NodeDetection | NextDetection | ReactDetection;
  /** Cross-cutting layers (frontend rules, Tailwind) applied on top of the pack. */
  overlays: Overlays;
}

export function detectStack(targetDir: string): DetectionResult | null {
  const packageJsonPath = join(targetDir, "package.json");
  const gemfilePath = join(targetDir, "Gemfile");
  const railsAppPath = join(targetDir, "config", "application.rb");

  if (existsSync(gemfilePath) && existsSync(railsAppPath)) {
    return detectRails(targetDir, gemfilePath);
  }

  if (existsSync(packageJsonPath)) {
    return detectNode(targetDir, packageJsonPath);
  }

  return null;
}

function detectRails(targetDir: string, gemfilePath: string): DetectionResult {
  const gemfile = readFileSync(gemfilePath, "utf-8");
  const hasRspec = gemfile.includes("rspec-rails");
  const hasRubocop = gemfile.includes("rubocop");
  const hasBinRubocop = existsSync(join(targetDir, "bin", "rubocop"));
  const hasBinRails = existsSync(join(targetDir, "bin", "rails"));

  let linter: RailsDetection["linter"] = null;
  if (hasBinRubocop) {
    linter = "bin_rubocop";
  } else if (hasRubocop) {
    linter = "bundle_rubocop";
  }

  return {
    pack: "rails",
    reason: "Detected Gemfile + config/application.rb",
    details: {
      testRunner: hasRspec ? "rspec" : "minitest",
      linter,
      hasBinRails,
    },
    overlays: { names: [] },
  };
}

interface NodeProject {
  pkg: Record<string, unknown>;
  deps: Record<string, string>;
  baseDetails: NodeDetection;
}

/** Parses package.json and the stack facts every Node-based pack shares. Null when it is unreadable. */
function readNodeProject(targetDir: string, packageJsonPath: string): NodeProject | null {
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }

  const deps = {
    ...(pkg["dependencies"] as Record<string, string> ?? {}),
    ...(pkg["devDependencies"] as Record<string, string> ?? {}),
  };

  const scripts = pkg["scripts"] as Record<string, string> ?? {};
  const hasVitest = "vitest" in deps;
  const hasJest = "jest" in deps;
  const hasTypeScript = "typescript" in deps;
  const hasTsConfig = existsSync(join(targetDir, "tsconfig.json"));
  const hasLintScript = "lint" in scripts;
  const hasTypecheckScript = "typecheck" in scripts;

  const baseDetails: NodeDetection = {
    testRunner: hasVitest ? "vitest" : hasJest ? "jest" : null,
    hasLintScript,
    hasTypecheckScript,
    hasTypeScript,
    hasTsConfig,
  };

  return { pkg, deps, baseDetails };
}

function detectNode(targetDir: string, packageJsonPath: string): DetectionResult | null {
  const project = readNodeProject(targetDir, packageJsonPath);
  if (!project) {
    return null;
  }
  const { pkg, deps, baseDetails } = project;

  if ("next" in deps) {
    const hasPlaywright = "@playwright/test" in deps;
    const hasPrisma = "prisma" in deps || "@prisma/client" in deps;
    const hasDrizzle = "drizzle-orm" in deps;

    const details: NextDetection = {
      ...baseDetails,
      e2e: hasPlaywright ? "playwright" : null,
      orm: hasPrisma ? "prisma" : hasDrizzle ? "drizzle" : null,
    };

    return {
      pack: "next",
      reason: "Detected package.json with next dependency",
      details,
      overlays: detectOverlays(targetDir, "next"),
    };
  }

  // Checked after Next.js: a Next app also depends on react and react-dom
  if (hasReactDeps(pkg)) {
    return {
      pack: "react",
      reason: "Detected package.json with react and react-dom dependencies",
      details: detectReact(targetDir, pkg, deps, baseDetails),
      overlays: detectOverlays(targetDir, "react"),
    };
  }

  return {
    pack: "node",
    reason: "Detected package.json",
    details: baseDetails,
    overlays: { names: [] },
  };
}

export interface PackConfig {
  components: Array<{
    name: string;
    paths: string[];
    test?: { command: string; timeout?: number };
    lint?: { command: string };
    typecheck?: { command: string };
  }>;
  protectedPaths: string[];
  planDir: string;
  approval: { mode: string; exemptPaths: string[] };
  checks: { maxRetries: number; defaultTimeout: number; runOn: string; strict?: boolean };
  runLog: { enabled: boolean; dir: string };
  secretScan?: {
    enabled: boolean;
    scanner: string;
    allowlist?: { paths?: string[]; rules?: string[]; fingerprints?: string[] };
    blockOn: string[];
  };
  usage?: {
    enabled: boolean;
    jsonl: boolean;
    summary: boolean;
    otel?: { enabled: boolean; endpoint?: string };
  };
  $schema?: string;
}

function defaultSecretScan(pack: PackName): NonNullable<PackConfig["secretScan"]> {
  if (pack === "rails") {
    return {
      enabled: true,
      scanner: "auto",
      allowlist: {
        // Encrypted credentials are expected; master.key is always blocked by scanner rules
        paths: ["config/credentials.yml.enc", "config/credentials/**/*.yml.enc"],
      },
      blockOn: ["commit", "push", "write"],
    };
  }
  return {
    enabled: true,
    scanner: "auto",
    allowlist: { paths: [] },
    blockOn: ["commit", "push", "write"],
  };
}

function defaultUsage(): NonNullable<PackConfig["usage"]> {
  return {
    enabled: true,
    jsonl: true,
    summary: true,
    otel: { enabled: false },
  };
}

function buildRailsConfig(detection: RailsDetection): PackConfig {
  const { testRunner, linter, hasBinRails } = detection;

  const testPrefix = testRunner === "rspec" ? "bundle exec rspec" : hasBinRails ? "bin/rails test" : "bundle exec rails test";

  // Check commands run when the agent settles, long after init. A fresh Rails
  // app has no test/jobs, test/lib or app/services, and `rails test`, rspec and
  // rubocop all exit non-zero on a path that does not exist, which would fail
  // the check on every run. Resolve the paths when the command runs: only the
  // ones that exist are passed, and with none the tool covers the whole project.
  const existing = (dirs: string[]) => `$(ls -d ${dirs.join(" ")} 2>/dev/null)`;
  const testCommand = (rspecDirs: string[], minitestDirs: string[]) =>
    `${testPrefix} ${existing(testRunner === "rspec" ? rspecDirs : minitestDirs)}`;
  const lintCommand = (dirs: string[]): string | undefined => {
    if (!linter) return undefined;
    return `${linter === "bin_rubocop" ? "bin/rubocop" : "bundle exec rubocop"} ${existing(dirs)}`;
  };

  const components: PackConfig["components"] = [
    {
      name: "models",
      paths: ["app/models/**"],
      test: { command: testCommand(["spec/models"], ["test/models"]), timeout: 120000 },
    },
    {
      name: "controllers",
      paths: ["app/controllers/**"],
      test: {
        command: testCommand(
          ["spec/controllers", "spec/requests"],
          ["test/controllers", "test/integration"]
        ),
        timeout: 120000,
      },
    },
    {
      name: "services",
      paths: ["app/services/**", "app/jobs/**"],
      test: {
        command: testCommand(
          ["spec/services", "spec/jobs"],
          ["test/services", "test/jobs"]
        ),
        timeout: 120000,
      },
    },
    {
      name: "lib",
      paths: ["lib/**"],
      test: { command: testCommand(["spec/lib"], ["test/lib"]), timeout: 60000 },
    },
  ];

  for (const comp of components) {
    const lint = lintCommand(comp.paths.map((p) => p.replace("/**", "")));
    if (lint) {
      comp.lint = { command: lint };
    }
  }

  return {
    $schema: "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
    components,
    protectedPaths: [
      ".env",
      ".env.*",
      "config/credentials.yml.enc",
      "config/credentials/**",
      "config/master.key",
      "db/schema.rb",
      "db/structure.sql",
      "Gemfile.lock",
    ],
    planDir: "docs/plans",
    approval: { mode: "required", exemptPaths: [] },
    checks: { maxRetries: 2, defaultTimeout: 180000, runOn: "settle" },
    runLog: { enabled: true, dir: ".pi/runs" },
    secretScan: defaultSecretScan("rails"),
    usage: defaultUsage(),
  };
}

function buildNodeConfig(detection: NodeDetection): PackConfig {
  const { testRunner, hasLintScript, hasTypecheckScript, hasTypeScript, hasTsConfig } = detection;

  const component: PackConfig["components"][0] = {
    name: "app",
    paths: ["src/**", "lib/**"],
  };

  if (testRunner) {
    component.test = { command: "npm test", timeout: 60000 };
  }

  if (hasLintScript) {
    component.lint = { command: "npm run lint" };
  }

  if (hasTypecheckScript) {
    component.typecheck = { command: "npm run typecheck" };
  } else if ((hasTypeScript || hasTsConfig) && !hasTypecheckScript) {
    component.typecheck = { command: "npx tsc --noEmit" };
  }

  return {
    $schema: "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
    components: [component],
    protectedPaths: [
      ".env",
      ".env.*",
      "package-lock.json",
      "yarn.lock",
      "pnpm-lock.yaml",
    ],
    planDir: "docs/plans",
    approval: { mode: "required", exemptPaths: [] },
    checks: { maxRetries: 2, defaultTimeout: 60000, runOn: "settle" },
    runLog: { enabled: true, dir: ".pi/runs" },
    secretScan: defaultSecretScan("node"),
    usage: defaultUsage(),
  };
}

function buildNextConfig(detection: NextDetection): PackConfig {
  const { testRunner, hasLintScript, hasTypecheckScript, hasTypeScript, hasTsConfig, orm } = detection;

  const components: PackConfig["components"] = [];

  const componentDefs = [
    { name: "app", paths: ["app/**", "src/app/**"] },
    { name: "pages", paths: ["pages/**", "src/pages/**"] },
    { name: "ui", paths: ["components/**", "src/components/**"] },
    { name: "lib", paths: ["lib/**", "utils/**", "src/lib/**", "src/utils/**"] },
  ];

  for (const def of componentDefs) {
    const comp: PackConfig["components"][0] = {
      name: def.name,
      paths: def.paths,
    };
    if (testRunner) {
      comp.test = { command: "npm test", timeout: 60000 };
    }
    if (hasLintScript) {
      comp.lint = { command: "npm run lint" };
    }
    if (hasTypecheckScript) {
      comp.typecheck = { command: "npm run typecheck" };
    } else if (hasTypeScript || hasTsConfig) {
      // Next 15.5+ declares globals like `LayoutProps` in generated types (.next/types), which a
      // fresh clone does not have until `next dev`/`next build`/`next typegen` has run, so a bare
      // tsc fails on an untouched app. typegen is a no-op error on older Next, hence the `;`.
      comp.typecheck = { command: "npx --no-install next typegen >/dev/null 2>&1; npx tsc --noEmit" };
    }
    components.push(comp);
  }

  const protectedPaths = [
    ".env",
    ".env.*",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "next.config.js",
    "next.config.mjs",
    "next.config.ts",
  ];

  if (orm === "prisma") {
    protectedPaths.push("prisma/migrations/**");
  }
  if (orm === "drizzle") {
    protectedPaths.push("drizzle/**/*.sql");
  }

  return {
    $schema: "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
    components,
    protectedPaths,
    planDir: "docs/plans",
    approval: { mode: "required", exemptPaths: [] },
    checks: { maxRetries: 2, defaultTimeout: 120000, runOn: "settle" },
    runLog: { enabled: true, dir: ".pi/runs" },
    secretScan: defaultSecretScan("next"),
    usage: defaultUsage(),
  };
}

function buildConfig(detection: DetectionResult): PackConfig {
  switch (detection.pack) {
    case "rails":
      return buildRailsConfig(detection.details as RailsDetection);
    case "next":
      return buildNextConfig(detection.details as NextDetection);
    case "node":
      return buildNodeConfig(detection.details as NodeDetection);
    case "react":
      return buildReactConfig(detection.details as ReactDetection, {
        secretScan: defaultSecretScan("react"),
        usage: defaultUsage(),
      });
  }
}

function loadPackFragment(packName: PackName | OverlayName, file = "AGENTS.fragment.md"): string {
  const fragmentPath = join(REPO_ROOT, "packs", packName, file);
  if (!existsSync(fragmentPath)) {
    return "";
  }
  return readFileSync(fragmentPath, "utf-8");
}

/** Overlay fragments in the order the overlays are listed; Tailwind adds the section for its major version. */
function loadOverlayFragments(overlays: Overlays): string[] {
  const fragments: string[] = [];
  for (const name of overlays.names) {
    fragments.push(loadPackFragment(name));
    if (name === "tailwind" && overlays.tailwindVersion) {
      fragments.push(loadPackFragment(name, `AGENTS.v${overlays.tailwindVersion}.fragment.md`));
    }
  }
  return fragments.filter(Boolean);
}

function loadBaseTemplate(): string {
  const templatePath = join(REPO_ROOT, "templates", "AGENTS.md");
  return readFileSync(templatePath, "utf-8");
}

function customizeAgentsMd(
  baseTemplate: string,
  fragments: string[],
  projectName: string,
  bootCommand = "npm start"
): string {
  let content = baseTemplate
    .replace(/\[Project Name\]/g, projectName)
    .replace(/\[One paragraph describing the project.*?\]/g, "(TODO: Describe your project)")
    .replace(/\[List the commands.*?\]/g, "(See harness.json for commands)")
    .replace(/\[command to start the app\]/g, bootCommand)
    .replace(/\[command to run tests\]/g, "npm test")
    .replace(/\[command to run linter\]/g, "npm run lint")
    .replace(/\[command to run type checker\]/g, "npm run typecheck")
    .replace(/\[Project-specific conventions.*?\]/g, "(TODO: Add your conventions)");

  for (const fragment of fragments) {
    content += "\n" + fragment;
  }

  return content;
}

interface ScaffoldResult {
  filesWritten: string[];
  filesSkipped: string[];
  errors: string[];
  hookMessage?: string;
  /** Overlays applied on top of the pack (set once a pack is chosen). */
  overlays?: Overlays;
  /** Set when the installed hook cannot find pi-harness and would block every commit. */
  hookWarning?: string;
}

export function scaffold(targetDir: string, options: InitOptions): ScaffoldResult {
  const result: ScaffoldResult = {
    filesWritten: [],
    filesSkipped: [],
    errors: [],
  };

  let detection: DetectionResult | null = detectStack(targetDir);
  let packName: PackName;

  if (options.pack) {
    packName = options.pack;
    if (!detection) {
      detection = createDefaultDetection(packName, targetDir);
    } else if (detection.pack !== packName) {
      detection = { ...detection, pack: packName };
      detection = createDefaultDetection(packName, targetDir);
    }
  } else {
    if (!detection) {
      result.errors.push(
        "Could not detect project stack. Use --pack <node|next|react|rails> to specify."
      );
      return result;
    }
    packName = detection.pack;
  }

  result.overlays = detection.overlays;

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

  const harnessConfig = buildConfig(detection);
  if (options.strict) {
    harnessConfig.checks.strict = true;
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
  const fragments = [loadPackFragment(packName), ...loadOverlayFragments(detection.overlays)].filter(Boolean);
  const projectName = getProjectName(targetDir);
  const bootCommand = packName === "react" ? (detection.details as ReactDetection).bootCommand ?? undefined : undefined;
  const agentsContent = customizeAgentsMd(baseTemplate, fragments, projectName, bootCommand);
  writeFileSync(agentsPath, agentsContent);
  result.filesWritten.push(agentsPath);

  mkdirSync(planDir, { recursive: true });
  result.filesWritten.push(planDir);

  // Run logs and usage JSONL are local artifacts; keep them out of git
  const runLogDir = harnessConfig.runLog?.dir ?? ".pi/runs";
  if (ensureGitignoreEntries(targetDir, [`${runLogDir.replace(/^\.\//, "").replace(/\/+$/, "")}/`])) {
    result.filesWritten.push(join(targetDir, ".gitignore"));
  }

  const planTemplateSrc = join(REPO_ROOT, "templates", "plan-document.md");
  const planTemplateDst = join(planDir, "000-template.md");
  if (existsSync(planTemplateSrc) && (!existsSync(planTemplateDst) || options.force)) {
    copyFileSync(planTemplateSrc, planTemplateDst);
    result.filesWritten.push(planTemplateDst);
  }

  if (!options.noHooks) { // default: install hooks
    const gitDir = join(targetDir, ".git");
    if (existsSync(gitDir)) {
      try {
        const hookResult = installPreCommitHook(targetDir);
        result.hookMessage = hookResult.message;
        if (hookResult.installed) {
          result.filesWritten.push(hookResult.path);
        }
        if (!hookCanRunPiHarness(targetDir)) {
          result.hookWarning =
            "The pre-commit hook needs a pi-harness binary and none was found in node_modules/.bin or on PATH, " +
            "so every commit will fail until you install one from GitHub source: " +
            "git clone https://github.com/flatanimals/pi-harness.git && npm ci --omit=dev --prefix pi-harness && npm install -g ./pi-harness " +
            "(keep the clone; the global command links to it). Node projects with a package.json can use " +
            "npm install -D github:flatanimals/pi-harness instead. The npm package @flatanimals/pi-harness is coming soon, not yet published. " +
            "Or re-run init with --no-hooks and remove the block from .git/hooks/pre-commit.";
        }
      } catch (err) {
        result.hookMessage = `Hook install skipped: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      result.hookMessage = "No .git directory; skipped pre-commit hook install";
    }
  } else {
    result.hookMessage = "Skipped pre-commit hook (--no-hooks)";
  }

  return result;
}

/**
 * Append entries to targetDir/.gitignore unless an equivalent entry (or a
 * parent directory entry) is already present. Returns true if it wrote.
 */
export function ensureGitignoreEntries(targetDir: string, entries: string[]): boolean {
  const path = join(targetDir, ".gitignore");
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "";
  const lines = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.replace(/^\//, "").replace(/\/+$/, ""))
  );

  const missing = entries.filter((entry) => {
    const parts = entry.replace(/^\//, "").replace(/\/+$/, "").split("/");
    // Covered if the entry or any parent directory is already ignored
    return !parts.some((_, i) => lines.has(parts.slice(0, i + 1).join("/")));
  });
  if (missing.length === 0) return false;

  const prefix = existing === "" ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  writeFileSync(path, `${existing}${prefix}# pi-harness run logs\n${missing.join("\n")}\n`);
  return true;
}

function createDefaultDetection(packName: PackName, targetDir: string): DetectionResult {
  switch (packName) {
    case "rails":
      return {
        pack: "rails",
        reason: "Pack override",
        details: {
          testRunner: "rspec",
          linter: existsSync(join(targetDir, "bin", "rubocop")) ? "bin_rubocop" : null,
          hasBinRails: existsSync(join(targetDir, "bin", "rails")),
        },
        overlays: { names: [] },
      };
    case "next":
      return {
        pack: "next",
        reason: "Pack override",
        details: {
          testRunner: null,
          hasLintScript: false,
          hasTypecheckScript: false,
          hasTypeScript: false,
          hasTsConfig: existsSync(join(targetDir, "tsconfig.json")),
          orm: null,
          e2e: null,
        },
        overlays: detectOverlays(targetDir, "next"),
      };
    case "react": {
      const packageJsonPath = join(targetDir, "package.json");
      const project = existsSync(packageJsonPath) ? readNodeProject(targetDir, packageJsonPath) : null;
      const pkg = project?.pkg ?? {};
      const deps = project?.deps ?? {};
      const base: NodeDetection = project?.baseDetails ?? {
        testRunner: null,
        hasLintScript: false,
        hasTypecheckScript: false,
        hasTypeScript: false,
        hasTsConfig: existsSync(join(targetDir, "tsconfig.json")),
      };
      return {
        pack: "react",
        reason: "Pack override",
        details: detectReact(targetDir, pkg, deps, base),
        overlays: detectOverlays(targetDir, "react"),
      };
    }
    case "node":
      return {
        pack: "node",
        reason: "Pack override",
        details: {
          testRunner: null,
          hasLintScript: false,
          hasTypecheckScript: false,
          hasTypeScript: false,
          hasTsConfig: existsSync(join(targetDir, "tsconfig.json")),
        },
        overlays: { names: [] },
      };
  }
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
    noHooks: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--pack" || arg === "-p") {
      const value = args[++i];
      if (value === "node" || value === "next" || value === "react" || value === "rails") {
        options.pack = value;
      } else {
        console.error(`Invalid pack: ${value}. Must be one of: node, next, react, rails`);
        process.exit(1);
      }
    } else if (arg === "--yes" || arg === "-y") {
      options.yes = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--no-hooks") {
      options.noHooks = true;
    } else if (arg === "--strict") {
      options.strict = true;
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
  npx --yes --package github:flatanimals/pi-harness pi-harness init [options] [directory]
  node bin/pi-harness.mjs init [options] [directory]

Options:
  --pack, -p <name>   Stack pack: node, next, react, or rails (auto-detected if omitted)
  --yes, -y           Run non-interactively (no prompts)
  --force, -f         Overwrite existing files
  --no-hooks          Skip installing the secret-scan pre-commit hook
  --strict            Lint warnings fail the checks gate (writes checks.strict: true)
  --dir, -d <path>    Target directory (default: current directory)
  --help, -h          Show this help

Examples:
  npx --yes --package github:flatanimals/pi-harness pi-harness init
  node bin/pi-harness.mjs init --pack next
  node bin/pi-harness.mjs init --force ./my-app

After init, install the harness:
  pi install git:github.com/flatanimals/pi-harness

Then enable it in Pi:
  /trust
`);
}

function describeOverlays(overlays: Overlays): string {
  return overlays.names
    .map((name) => (name === "tailwind" ? `tailwind (${overlays.tailwindVersion ? `v${overlays.tailwindVersion}` : "version unknown"})` : name))
    .join(", ");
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
    console.error("Use --pack <node|next|react|rails> to specify.");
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

  if (result.overlays && result.overlays.names.length > 0) {
    console.log(`Overlays: ${describeOverlays(result.overlays)}\n`);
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

  if (result.hookMessage) {
    console.log(`\nHook: ${result.hookMessage}`);
  }
  if (result.hookWarning) {
    console.warn(`\nWarning: ${result.hookWarning}`);
  }

  console.log(`
Next steps:
  1. Review and customize .pi/harness.json and AGENTS.md
  2. Install the harness: pi install git:github.com/flatanimals/pi-harness
  3. Enable in Pi: /trust
`);
}

// Run only when this file is the script being executed (tsx src/cli/init.ts).
// bin/pi-harness.mjs imports this module and calls run() itself; the old
// check also matched an argv[1] ending in "pi-harness", so a bin installed
// under node_modules/.bin ran init twice and the second run failed.
function isEntryPoint(): boolean {
  try {
    return realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  if (args[0] === "init" || !args[0] || args[0].startsWith("-")) {
    if (args[0] === "init") {
      args.shift();
    }
    run(args);
  } else {
    console.error(`Unknown command: ${args[0]}`);
    console.error("Usage: npx --yes --package github:flatanimals/pi-harness pi-harness init [options]");
    process.exit(1);
  }
}
