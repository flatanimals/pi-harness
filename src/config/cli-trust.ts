/**
 * CLI trust resolution for `pi-harness run` and `pi-harness scan`.
 *
 * Session gates use Pi's `ctx.isProjectTrusted()`. The launcher and scan
 * CLI are separate processes, so they apply the same saved trust.json
 * decision, auto-trust rule, and headless defaultProjectTrust fallback.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { findConfigPath, getConfig, getDefaultConfig } from "./loader.js";
import { restrictUntrustedConfig } from "./trust.js";
import type { HarnessConfigWithDefaults } from "./types.js";

const TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES = [
  "settings.json",
  "mcp.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
] as const;

function canonicalDir(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function agentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return resolve(envDir);
  return join(homedir(), ".pi", "agent");
}

function readTrustStore(): Record<string, boolean | null> {
  const path = join(agentDir(), "trust.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const data: Record<string, boolean | null> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true || value === false || value === null) data[key] = value;
    }
    return data;
  } catch {
    return {};
  }
}

function savedTrustDecision(cwd: string): boolean | null {
  const data = readTrustStore();
  let current = canonicalDir(cwd);
  while (true) {
    for (const [key, value] of Object.entries(data)) {
      if (canonicalDir(key) === current && (value === true || value === false)) {
        return value;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function configProjectDir(configPath: string): string {
  const dir = dirname(resolve(configPath));
  return dir.endsWith(`${sep}.pi`) || dir.endsWith("/.pi") ? dirname(dir) : dir;
}

function discoverConfigPath(cwd: string): string | null {
  let current = canonicalDir(cwd);
  while (true) {
    const found = findConfigPath(current);
    if (found) return found;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function directoryHasTrustRequiringResources(dir: string): boolean {
  const start = canonicalDir(dir);
  if (existsSync(join(start, "harness.json")) || existsSync(join(start, ".pi", "harness.json"))) {
    return true;
  }
  const configDir = join(start, ".pi");
  return TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES.some((entry) => existsSync(join(configDir, entry)));
}

function hasTrustRequiringProjectResources(cwd: string): boolean {
  const homeDir = canonicalDir(process.env.HOME || homedir());
  const userAgentsSkillsDir = canonicalDir(join(homeDir, ".agents", "skills"));
  const start = canonicalDir(cwd);
  if (directoryHasTrustRequiringResources(start)) return true;

  const configPath = discoverConfigPath(cwd);
  if (configPath) {
    const configRoot = configProjectDir(configPath);
    if (canonicalDir(configRoot) !== start && directoryHasTrustRequiringResources(configRoot)) {
      return true;
    }
    // harness.json / .pi/harness.json themselves require a trust decision
    return true;
  }

  let current = start;
  while (true) {
    if (current !== start && directoryHasTrustRequiringResources(current)) return true;
    const agentsSkillsDir = join(current, ".agents", "skills");
    if (canonicalDir(agentsSkillsDir) !== userAgentsSkillsDir && existsSync(agentsSkillsDir)) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function defaultProjectTrust(): "ask" | "always" | "never" {
  const settingsPath = join(agentDir(), "settings.json");
  if (!existsSync(settingsPath)) return "ask";
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8")) as { defaultProjectTrust?: unknown };
    if (parsed.defaultProjectTrust === "always" || parsed.defaultProjectTrust === "never") {
      return parsed.defaultProjectTrust;
    }
  } catch {
    // fall through to ask
  }
  return "ask";
}

/**
 * Effective project trust for a headless CLI process.
 * Matches Pi: saved decision wins; projects without trust-requiring
 * resources auto-trust unless saved false; otherwise headless ask/never
 * is untrusted.
 */
export function isCliProjectTrusted(cwd: string): boolean {
  const saved = savedTrustDecision(cwd);
  if (!hasTrustRequiringProjectResources(cwd)) {
    return saved ?? true;
  }
  if (saved !== null) return saved;
  return defaultProjectTrust() === "always";
}

export interface CliConfigResult {
  config: HarnessConfigWithDefaults;
  trusted: boolean;
  ignored: string[];
}

/** Load harness.json and apply the untrusted-project trust policy when needed. */
export function loadCliConfig(cwd: string): CliConfigResult {
  const config = getConfig(cwd);
  if (isCliProjectTrusted(cwd)) {
    return { config, trusted: true, ignored: [] };
  }
  const restricted = restrictUntrustedConfig(config, getDefaultConfig());
  return { config: restricted.config, trusted: false, ignored: restricted.ignored };
}
