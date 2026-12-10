/**
 * Frontend stack support for `pi-harness init`: the `react` pack and the
 * overlays (`frontend`, `tailwind`) that compose with the `react` and `next`
 * packs.
 *
 * A pack picks the project layout, check commands and protected paths. An
 * overlay is a cross-cutting layer: it adds an AGENTS.md fragment (and may be
 * detected independently of the pack), so Tailwind works the same on a Vite
 * app and on a Next.js app without being baked into either pack.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { NodeDetection, PackConfig } from "./init.js";

export type OverlayName = "frontend" | "tailwind";
export type TailwindVersion = "3" | "4";

export interface Overlays {
  /** Overlays to apply, in the order their fragments are appended. */
  names: OverlayName[];
  /** Set when `tailwind` is in `names`; null when the major version could not be determined. */
  tailwindVersion?: TailwindVersion | null;
}

export interface ReactDetection extends NodeDetection {
  bundler: "vite" | "cra" | "other";
  /** Body of the `test` script, or null when there is none. */
  testScript: string | null;
  /** `dev` script (Vite) or `start` script (CRA) used as the boot command; null when neither exists. */
  bootCommand: string | null;
  hasEslint: boolean;
  hasOxlint: boolean;
  hasPrettier: boolean;
  /** tsconfig.json delegates to other projects (`references`), as in the Vite react-ts template. */
  usesProjectReferences: boolean;
}

type Deps = Record<string, string>;

const TAILWIND_V4_PACKAGES = ["@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli", "@tailwindcss/turbopack"];
const TAILWIND_CONFIG_FILES = ["js", "cjs", "mjs", "ts", "cts", "mts"].map((ext) => `tailwind.config.${ext}`);
const ESLINT_CONFIG_FILES = [
  "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs",
  "eslint.config.ts", "eslint.config.mts", "eslint.config.cts",
  ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml", ".eslintrc.yaml",
];
const PRETTIER_CONFIG_FILES = [
  ".prettierrc", ".prettierrc.json", ".prettierrc.yml", ".prettierrc.yaml", ".prettierrc.json5",
  ".prettierrc.js", ".prettierrc.cjs", ".prettierrc.mjs", ".prettierrc.ts", ".prettierrc.toml",
  "prettier.config.js", "prettier.config.cjs", "prettier.config.mjs", "prettier.config.ts",
];

/** True when package.json declares both `react` and `react-dom` (dependencies, devDependencies or peerDependencies). */
export function hasReactDeps(pkg: Record<string, unknown>): boolean {
  const all: Deps = {
    ...((pkg["peerDependencies"] as Deps | undefined) ?? {}),
    ...((pkg["dependencies"] as Deps | undefined) ?? {}),
    ...((pkg["devDependencies"] as Deps | undefined) ?? {}),
  };
  return "react" in all && "react-dom" in all;
}

export function detectReact(
  targetDir: string,
  pkg: Record<string, unknown>,
  deps: Deps,
  base: NodeDetection
): ReactDetection {
  const scripts = (pkg["scripts"] as Record<string, string> | undefined) ?? {};
  const hasViteConfig = ["js", "ts", "mjs", "mts", "cjs", "cts"].some((ext) => existsSync(join(targetDir, `vite.config.${ext}`)));
  const bundler: ReactDetection["bundler"] =
    hasViteConfig || "vite" in deps ? "vite" : "react-scripts" in deps ? "cra" : "other";

  const bootScript = "dev" in scripts ? "dev" : "start" in scripts ? "start" : null;

  return {
    ...base,
    bundler,
    testScript: scripts["test"] ?? null,
    bootCommand: bootScript === "start" ? "npm start" : bootScript ? `npm run ${bootScript}` : null,
    hasOxlint: "oxlint" in deps,
    hasEslint: "eslint" in deps && ESLINT_CONFIG_FILES.some((f) => existsSync(join(targetDir, f))),
    hasPrettier:
      "prettier" in deps &&
      (PRETTIER_CONFIG_FILES.some((f) => existsSync(join(targetDir, f))) || "prettier" in pkg),
    usesProjectReferences: tsconfigHasReferences(targetDir),
  };
}

function tsconfigHasReferences(targetDir: string): boolean {
  try {
    // tsconfig.json is JSONC (the Vite template has comments), so match instead of parse
    return /"references"\s*:\s*\[/.test(readFileSync(join(targetDir, "tsconfig.json"), "utf-8"));
  } catch {
    return false;
  }
}

/**
 * Overlays that apply on top of a pack. Only React-based packs (`react`, `next`)
 * get the frontend overlay; Tailwind is detected independently of the pack.
 */
export function detectOverlays(targetDir: string, pack: string): Overlays {
  if (pack !== "react" && pack !== "next") {
    return { names: [] };
  }

  const names: OverlayName[] = ["frontend"];
  const tailwind = detectTailwind(targetDir);
  if (!tailwind.detected) {
    return { names };
  }
  names.push("tailwind");
  return { names, tailwindVersion: tailwind.version };
}

export interface TailwindDetection {
  detected: boolean;
  version: TailwindVersion | null;
}

/**
 * Tailwind is detected from any of: a `tailwindcss` / `@tailwindcss/*` dependency,
 * a v3 `tailwind.config.*`, a v4 `@import "tailwindcss"` or a v3 `@tailwind`
 * directive in the project's CSS.
 *
 * Version: v4-only packages win, then the declared range of `tailwindcss`, then
 * what the CSS and config file look like. Anything else is null: the AGENTS.md
 * fragment then tells the agent to read the installed version instead of guessing.
 */
export function detectTailwind(targetDir: string): TailwindDetection {
  let deps: Deps = {};
  try {
    const pkg = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf-8")) as Record<string, unknown>;
    deps = {
      ...((pkg["dependencies"] as Deps | undefined) ?? {}),
      ...((pkg["devDependencies"] as Deps | undefined) ?? {}),
    };
  } catch {
    // no readable package.json: fall through to file-based signals
  }

  const hasPackage = "tailwindcss" in deps || TAILWIND_V4_PACKAGES.some((p) => p in deps);
  const hasConfigFile = TAILWIND_CONFIG_FILES.some((f) => existsSync(join(targetDir, f)));
  const css = scanCss(targetDir);

  if (!hasPackage && !hasConfigFile && !css.v4Import && !css.v3Directive) {
    return { detected: false, version: null };
  }

  const range = majorOf(deps["tailwindcss"]);
  let version: TailwindVersion | null = null;
  if (TAILWIND_V4_PACKAGES.some((p) => p in deps)) {
    version = "4";
  } else if (range === 3 || range === 4) {
    version = String(range) as TailwindVersion;
  } else if (css.v4Import) {
    version = "4";
  } else if (css.v3Directive || hasConfigFile) {
    version = "3";
  }
  return { detected: true, version };
}

/** First major version in a semver range ("^4.1.0" -> 4); null for tags like "latest" or "workspace:*". */
function majorOf(range: string | undefined): number | null {
  const match = range?.match(/^[\^~>=<v\s]*(\d+)\./) ?? range?.match(/^[\^~>=<v\s]*(\d+)$/);
  return match ? Number(match[1]) : null;
}

const CSS_ROOTS = ["", "src", "app", "styles", "assets"];
const MAX_CSS_DEPTH = 3;
const MAX_CSS_FILES = 200;
const MAX_CSS_BYTES = 256 * 1024;

function scanCss(targetDir: string): { v4Import: boolean; v3Directive: boolean } {
  const found = { v4Import: false, v3Directive: false };
  let seen = 0;

  const walk = (dir: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.v4Import || seen >= MAX_CSS_FILES) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_CSS_DEPTH && entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() && entry.name.endsWith(".css")) {
        seen++;
        try {
          if (statSync(full).size > MAX_CSS_BYTES) continue;
          const text = readFileSync(full, "utf-8");
          // v4: `@import "tailwindcss";` (also `tailwindcss/preflight` etc.). v3: `@tailwind base;`
          if (/@import\s+(?:url\()?["']tailwindcss(?:\/[^"']*)?["']/.test(text)) found.v4Import = true;
          if (/@tailwind\s+(?:base|components|utilities)\b/.test(text)) found.v3Directive = true;
        } catch {
          // unreadable file: ignore
        }
      }
    }
  };

  for (const root of CSS_ROOTS) {
    // The project root is scanned shallowly (files only); named source dirs go deeper
    if (root === "") {
      walk(targetDir, MAX_CSS_DEPTH);
    } else {
      walk(join(targetDir, root), 0);
    }
  }
  return found;
}

/**
 * Shell fragment that runs `prettier --check` on the files git sees as modified
 * or untracked, and nothing when there are none. Checking only those files keeps
 * the check from failing on a fresh app whose existing files were never formatted.
 * The braces matter: without them a failing `npm run lint &&` would not stop the `;` that follows.
 */
const PRETTIER_CHECK_DIRTY =
  `{ files=""; for f in $(git ls-files -m -o --exclude-standard); do [ -f "$f" ] && files="$files $f"; done; ` +
  `[ -z "$files" ] || npx --no-install prettier --check --ignore-unknown $files; }`;

function testCommand(d: ReactDetection): string | undefined {
  const script = d.testScript;
  if (script) {
    // A fresh project with a runner but no tests yet exits non-zero on "no tests found". Pass the
    // flag only when the script is a plain vitest/jest call; anything else is the project's own.
    const plain = !/[&|;<>]/.test(script);
    if (plain && /^vitest(\s|$)/.test(script)) return "npm test -- --run --passWithNoTests";
    if (plain && /^jest(\s|$)/.test(script)) return "npm test -- --passWithNoTests";
    return "npm test";
  }
  if (d.testRunner === "vitest") return "npx --no-install vitest run --passWithNoTests";
  if (d.testRunner === "jest") return "npx --no-install jest --passWithNoTests";
  return undefined;
}

function lintCommand(d: ReactDetection): string | undefined {
  const parts: string[] = [];
  if (d.hasLintScript) {
    parts.push("npm run lint");
  } else if (d.hasEslint) {
    parts.push("npx --no-install eslint .");
  } else if (d.hasOxlint) {
    parts.push("npx --no-install oxlint");
  }
  if (d.hasPrettier) {
    parts.push(PRETTIER_CHECK_DIRTY);
  }
  return parts.length > 0 ? parts.join(" && ") : undefined;
}

function typecheckCommand(d: ReactDetection): string | undefined {
  if (d.hasTypecheckScript) return "npm run typecheck";
  // Only with typescript installed: npx would otherwise download it
  if (!d.hasTypeScript) return undefined;
  // `tsc --noEmit` on a solution-style tsconfig (references, "files": []) checks nothing
  return d.usesProjectReferences ? "npx --no-install tsc -b" : "npx --no-install tsc --noEmit";
}

export function buildReactConfig(d: ReactDetection, defaults: { secretScan: NonNullable<PackConfig["secretScan"]>; usage: NonNullable<PackConfig["usage"]> }): PackConfig {
  const component: PackConfig["components"][0] = {
    name: "app",
    // Source, tests, and the config files whose changes can break lint, types or the build
    paths: [
      "src/**", "index.html", "test/**", "tests/**",
      "package.json", "tsconfig*.json", "vite.config.*", "vitest.config.*",
      "tailwind.config.*", "postcss.config.*", "eslint.config.*",
    ],
  };

  const test = testCommand(d);
  if (test) component.test = { command: test, timeout: 60000 };
  const lint = lintCommand(d);
  if (lint) component.lint = { command: lint };
  const typecheck = typecheckCommand(d);
  if (typecheck) component.typecheck = { command: typecheck };

  const protectedPaths = [
    ".env",
    ".env.*",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lock",
    "bun.lockb",
    "vite.config.*",
    "dist/**",
    "coverage/**",
  ];
  if (d.bundler === "cra") {
    protectedPaths.push("build/**");
  }

  return {
    $schema: "https://raw.githubusercontent.com/flatanimals/pi-harness/main/schemas/harness.schema.json",
    components: [component],
    protectedPaths,
    planDir: "docs/plans",
    approval: { mode: "required", exemptPaths: [] },
    checks: { maxRetries: 2, defaultTimeout: 120000, runOn: "settle" },
    runLog: { enabled: true, dir: ".pi/runs" },
    secretScan: defaults.secretScan,
    usage: defaults.usage,
  };
}
