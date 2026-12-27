/**
 * Launcher-computed handoff provenance.
 *
 * Values come from the frozen startup state of `pi-harness run` (package
 * version, resolved base commit, trust-sanitized effective config). They are
 * never read back from agent-writable worktree files.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { findConfigPath } from "../config/loader.js";
import type { HarnessConfigWithDefaults } from "../config/types.js";
import { defaultEvalConfigPath } from "../eval/loader.js";
import { spawnChildEnv } from "./child-env.js";

export type ConfigSource = "defaults" | "trusted-repo" | "untrusted-sanitized";

export interface HandoffProvenance {
  harnessVersion: string;
  baseRef: string;
  baseCommit: string;
  configSource: ConfigSource;
  configBlobSha?: string;
  effectiveConfigSha256: string;
  evalSuiteSha256?: string;
}

export interface ComputeProvenanceOptions {
  repoRoot: string;
  baseRef: string;
  baseCommit: string;
  config: HarnessConfigWithDefaults;
  trusted: boolean;
  /** When true, hash `.pi/evals.json` if the file exists. */
  evalsRan?: boolean;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hashEffectiveConfig(config: unknown): string {
  return sha256Hex(canonicalJson(config));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = canonicalize(child);
    }
    return out;
  }
  return value;
}

export function readHarnessVersion(): string {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.length > 0 ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

export function resolveConfigSource(repoRoot: string, trusted: boolean): ConfigSource {
  if (!findConfigPath(repoRoot)) return "defaults";
  return trusted ? "trusted-repo" : "untrusted-sanitized";
}

function gitBlobSha(repoRoot: string, commit: string, relPath: string): string | undefined {
  const spec = `${commit}:${relPath.replace(/\\/g, "/")}`;
  const result = spawnSync("git", ["rev-parse", "--verify", spec], {
    cwd: repoRoot,
    encoding: "utf-8",
    env: spawnChildEnv(),
  });
  if (result.status !== 0) return undefined;
  const sha = (result.stdout ?? "").trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
}

/** Git blob SHA of the repo config at `baseCommit`, or undefined when untracked/absent. */
export function configBlobShaAtCommit(repoRoot: string, baseCommit: string): string | undefined {
  const configPath = findConfigPath(repoRoot);
  if (!configPath) return undefined;
  const rel = relative(resolve(repoRoot), resolve(configPath));
  if (!rel || rel.startsWith("..")) return undefined;
  return gitBlobSha(repoRoot, baseCommit, rel);
}

export function hashEvalSuiteFile(repoRoot: string): string | undefined {
  const path = defaultEvalConfigPath(repoRoot);
  if (!existsSync(path)) return undefined;
  try {
    return sha256Hex(readFileSync(path));
  } catch {
    return undefined;
  }
}

export function computeHandoffProvenance(options: ComputeProvenanceOptions): HandoffProvenance {
  const provenance: HandoffProvenance = {
    harnessVersion: readHarnessVersion(),
    baseRef: options.baseRef,
    baseCommit: options.baseCommit,
    configSource: resolveConfigSource(options.repoRoot, options.trusted),
    effectiveConfigSha256: hashEffectiveConfig(options.config),
  };
  const blob = configBlobShaAtCommit(options.repoRoot, options.baseCommit);
  if (blob) provenance.configBlobSha = blob;
  if (options.evalsRan) {
    const evalHash = hashEvalSuiteFile(options.repoRoot);
    if (evalHash) provenance.evalSuiteSha256 = evalHash;
  }
  return provenance;
}

export function withEvalSuiteHash(
  provenance: HandoffProvenance,
  repoRoot: string,
  evalsRan: boolean
): HandoffProvenance {
  const next = { ...provenance };
  if (!evalsRan) {
    delete next.evalSuiteSha256;
    return next;
  }
  const evalHash = hashEvalSuiteFile(repoRoot);
  if (!evalHash) {
    delete next.evalSuiteSha256;
    return next;
  }
  next.evalSuiteSha256 = evalHash;
  return next;
}
