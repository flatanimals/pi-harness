/**
 * Launcher-computed handoff provenance.
 *
 * Values come from the frozen startup state of `pi-harness run` (package
 * version, resolved base commit, trust-sanitized effective config). They are
 * never read back from agent-writable worktree files.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
  configPath?: string;
  configBlobSha?: string;
  configDirty?: boolean;
  effectiveConfigSha256: string;
  evalSuiteSha256?: string;
  referenceSuiteSha256?: string;
  /** Frozen `--allow-path` patterns from launcher startup. Absent when unrestricted. */
  allowedPaths?: string[];
}

export interface ComputeProvenanceOptions {
  repoRoot: string;
  baseRef: string;
  baseCommit: string;
  config: HarnessConfigWithDefaults;
  trusted: boolean;
  /** When true, hash `.pi/evals.json` and every loaded case file. */
  evalsRan?: boolean;
  /** Frozen eval-suite digest computed at launcher startup. */
  evalSuiteSha256?: string;
  /** Frozen reference-suite digest computed at launcher startup. */
  referenceSuiteSha256?: string;
  /** Frozen `--allow-path` patterns from launcher startup. */
  allowedPaths?: string[];
}

const CONFIG_CANDIDATES = [".pi/harness.json", "harness.json"] as const;
const DEFAULT_CASES_DIR = "evals/cases";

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

export function resolveConfigSource(repoRoot: string, trusted: boolean, baseCommit?: string): ConfigSource {
  const present = baseCommit ? Boolean(commitConfigPath(repoRoot, baseCommit)) : Boolean(findConfigPath(repoRoot));
  if (!present) return "defaults";
  return trusted ? "trusted-repo" : "untrusted-sanitized";
}

function git(repoRoot: string, args: string[]): { status: number; stdout: string } {
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf-8",
    env: spawnChildEnv(),
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

function gitBlobSha(repoRoot: string, commit: string, relPath: string): string | undefined {
  const spec = `${commit}:${relPath.replace(/\\/g, "/")}`;
  const result = git(repoRoot, ["rev-parse", "--verify", spec]);
  if (result.status !== 0) return undefined;
  const sha = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
}

function workingTreeRelPath(repoRoot: string): string | undefined {
  const configPath = findConfigPath(repoRoot);
  if (!configPath) return undefined;
  const rel = relative(resolve(repoRoot), resolve(configPath)).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) return undefined;
  return rel;
}

function commitConfigPath(repoRoot: string, baseCommit: string): string | undefined {
  for (const rel of CONFIG_CANDIDATES) {
    if (gitBlobSha(repoRoot, baseCommit, rel)) return rel;
  }
  return undefined;
}

function workingTreeBlobSha(repoRoot: string, relPath: string): string | undefined {
  const abs = join(repoRoot, relPath);
  if (!existsSync(abs)) return undefined;
  const result = git(repoRoot, ["hash-object", abs]);
  if (result.status !== 0) return undefined;
  const sha = result.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : undefined;
}

export interface ResolvedConfigBlob {
  configPath?: string;
  configBlobSha?: string;
  configDirty?: boolean;
}

/**
 * Resolve the config blob from the commit tree, not the working tree.
 * An untracked `.pi/harness.json` must not shadow a tracked root `harness.json`.
 */
export function resolveConfigBlobAtCommit(repoRoot: string, baseCommit: string): ResolvedConfigBlob {
  const commitPath = commitConfigPath(repoRoot, baseCommit);
  const workPath = workingTreeRelPath(repoRoot);
  const resolved: ResolvedConfigBlob = {};
  if (commitPath) {
    resolved.configPath = commitPath;
    const blob = gitBlobSha(repoRoot, baseCommit, commitPath);
    if (blob) resolved.configBlobSha = blob;
  } else if (workPath) {
    resolved.configPath = workPath;
  }

  if (commitPath && resolved.configBlobSha) {
    const workHash = workPath ? workingTreeBlobSha(repoRoot, workPath) : undefined;
    const dirty =
      workPath !== commitPath || workHash === undefined || workHash !== resolved.configBlobSha;
    if (dirty) resolved.configDirty = true;
  } else if (workPath) {
    resolved.configDirty = true;
  }
  return resolved;
}

/** Git blob SHA of the repo config at `baseCommit`, or undefined when untracked/absent. */
export function configBlobShaAtCommit(repoRoot: string, baseCommit: string): string | undefined {
  return resolveConfigBlobAtCommit(repoRoot, baseCommit).configBlobSha;
}

function listCaseFiles(casesDir: string): string[] {
  if (!existsSync(casesDir)) return [];
  return readdirSync(casesDir)
    .filter((name) => name.endsWith(".json") || name.endsWith(".jsonl"))
    .map((name) => join(casesDir, name))
    .filter((p) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

function casesDirFromSuite(repoRoot: string, suitePath: string): string {
  try {
    const parsed = JSON.parse(readFileSync(suitePath, "utf-8")) as { casesDir?: unknown };
    if (typeof parsed.casesDir === "string" && parsed.casesDir.length > 0) {
      return resolve(repoRoot, parsed.casesDir);
    }
  } catch {
    // Fall through to the default cases directory.
  }
  return resolve(repoRoot, DEFAULT_CASES_DIR);
}

/**
 * Hash `.pi/evals.json` plus every loaded case file under `casesDir`.
 * Canonical form is sorted relative path + file bytes.
 */
export function hashEvalSuite(repoRoot: string): string | undefined {
  const suitePath = defaultEvalConfigPath(repoRoot);
  if (!existsSync(suitePath)) return undefined;
  const files = [suitePath, ...listCaseFiles(casesDirFromSuite(repoRoot, suitePath))];
  const entries = files
    .map((abs) => {
      const resolved = resolve(abs);
      const rel = relative(resolve(repoRoot), resolved).replace(/\\/g, "/");
      const key = !rel || rel.startsWith("..") ? resolved.replace(/\\/g, "/") : rel;
      return { rel: key, bytes: readFileSync(abs) };
    })
    .filter((entry) => entry.rel.length > 0)
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (entries.length === 0) return undefined;
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(entry.rel);
    hash.update("\0");
    hash.update(entry.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** @deprecated Use hashEvalSuite; kept for call sites that hashed only evals.json. */
export function hashEvalSuiteFile(repoRoot: string): string | undefined {
  return hashEvalSuite(repoRoot);
}

export function computeHandoffProvenance(options: ComputeProvenanceOptions): HandoffProvenance {
  const provenance: HandoffProvenance = {
    harnessVersion: readHarnessVersion(),
    baseRef: options.baseRef,
    baseCommit: options.baseCommit,
    configSource: resolveConfigSource(options.repoRoot, options.trusted, options.baseCommit),
    effectiveConfigSha256: hashEffectiveConfig(options.config),
  };
  const blob = resolveConfigBlobAtCommit(options.repoRoot, options.baseCommit);
  if (blob.configPath) provenance.configPath = blob.configPath;
  if (blob.configBlobSha) provenance.configBlobSha = blob.configBlobSha;
  if (blob.configDirty) provenance.configDirty = true;
  if (options.evalSuiteSha256) {
    provenance.evalSuiteSha256 = options.evalSuiteSha256;
  } else if (options.evalsRan) {
    const evalHash = hashEvalSuite(options.repoRoot);
    if (evalHash) provenance.evalSuiteSha256 = evalHash;
  }
  if (options.referenceSuiteSha256) provenance.referenceSuiteSha256 = options.referenceSuiteSha256;
  if (options.allowedPaths && options.allowedPaths.length > 0) {
    provenance.allowedPaths = [...options.allowedPaths];
  }
  return provenance;
}

export function withEvalSuiteHash(
  provenance: HandoffProvenance,
  repoRoot: string,
  evalsRan: boolean
): HandoffProvenance {
  const next = { ...provenance };
  if (next.evalSuiteSha256) return next;
  if (!evalsRan) {
    delete next.evalSuiteSha256;
    return next;
  }
  const evalHash = hashEvalSuite(repoRoot);
  if (!evalHash) {
    delete next.evalSuiteSha256;
    return next;
  }
  next.evalSuiteSha256 = evalHash;
  return next;
}

export function parseStampedProvenance(raw: string | undefined): HandoffProvenance | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<HandoffProvenance>;
    if (
      typeof parsed.harnessVersion !== "string" ||
      typeof parsed.baseRef !== "string" ||
      typeof parsed.baseCommit !== "string" ||
      typeof parsed.configSource !== "string" ||
      typeof parsed.effectiveConfigSha256 !== "string"
    ) {
      return undefined;
    }
    if (
      parsed.configSource !== "defaults" &&
      parsed.configSource !== "trusted-repo" &&
      parsed.configSource !== "untrusted-sanitized"
    ) {
      return undefined;
    }
    const provenance: HandoffProvenance = {
      harnessVersion: parsed.harnessVersion,
      baseRef: parsed.baseRef,
      baseCommit: parsed.baseCommit,
      configSource: parsed.configSource,
      effectiveConfigSha256: parsed.effectiveConfigSha256,
    };
    if (typeof parsed.configPath === "string") provenance.configPath = parsed.configPath;
    if (typeof parsed.configBlobSha === "string") provenance.configBlobSha = parsed.configBlobSha;
    if (parsed.configDirty === true) provenance.configDirty = true;
    if (typeof parsed.evalSuiteSha256 === "string") provenance.evalSuiteSha256 = parsed.evalSuiteSha256;
    if (typeof parsed.referenceSuiteSha256 === "string") {
      provenance.referenceSuiteSha256 = parsed.referenceSuiteSha256;
    }
    if (Array.isArray(parsed.allowedPaths) && parsed.allowedPaths.every((item) => typeof item === "string")) {
      provenance.allowedPaths = [...(parsed.allowedPaths as string[])];
    }
    return provenance;
  } catch {
    return undefined;
  }
}
