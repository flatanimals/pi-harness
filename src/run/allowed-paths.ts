/**
 * Launcher-owned per-task path scope for `pi-harness run --allow-path`.
 *
 * Patterns are validated and frozen at startup. Enforcement reads the
 * complete git diff with NUL-delimited output so quoting, spaces, and
 * rename pairs cannot bypass the check. `harness.json` cannot set or
 * widen this constraint.
 */

import { spawnSync } from "node:child_process";
import { relativePathMatchesPattern } from "../utils/path-matcher.js";
import { GIT_STATUS_ARGS } from "../utils/git-status.js";
import { spawnChildEnv } from "./child-env.js";

export const ALLOWED_PATHS_ENV = "PI_HARNESS_ALLOWED_PATHS";

const CONTROL_BYTES = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

export type AllowPathValidation = { ok: true; pattern: string } | { ok: false; error: string };

/** Validate and normalize one `--allow-path` pattern. */
export function validateAllowPathPattern(raw: string): AllowPathValidation {
  if (typeof raw !== "string") {
    return { ok: false, error: "--allow-path requires a pattern" };
  }
  if (CONTROL_BYTES.test(raw)) {
    return { ok: false, error: "--allow-path pattern contains NUL or control bytes" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "--allow-path pattern is empty" };
  }
  if (trimmed.includes("\\")) {
    return { ok: false, error: `--allow-path pattern must use '/' separators (got ${JSON.stringify(raw)})` };
  }
  if (trimmed.startsWith("/") || WINDOWS_DRIVE.test(trimmed)) {
    return { ok: false, error: `--allow-path pattern must be repo-relative (got ${JSON.stringify(raw)})` };
  }

  let pattern = trimmed;
  while (pattern.startsWith("./")) pattern = pattern.slice(2);
  if (!pattern) {
    return { ok: false, error: "--allow-path pattern is empty" };
  }
  if (pattern.startsWith("/") || WINDOWS_DRIVE.test(pattern)) {
    return { ok: false, error: `--allow-path pattern must be repo-relative (got ${JSON.stringify(raw)})` };
  }

  const segments = pattern.split("/");
  const interior = pattern.endsWith("/") ? segments.slice(0, -1) : segments;
  if (interior.some((segment) => segment.length === 0)) {
    return { ok: false, error: `--allow-path pattern is malformed (got ${JSON.stringify(raw)})` };
  }
  if (interior.some((segment) => segment === ".." || segment === ".")) {
    return { ok: false, error: `--allow-path pattern must not contain '.' or '..' segments (got ${JSON.stringify(raw)})` };
  }
  if (pattern.includes("***") || /[\[\]{}]/.test(pattern)) {
    return { ok: false, error: `--allow-path pattern is malformed (got ${JSON.stringify(raw)})` };
  }
  if (interior.some((segment) => segment.includes("**") && segment !== "**")) {
    return { ok: false, error: `--allow-path pattern is malformed (got ${JSON.stringify(raw)})` };
  }
  return { ok: true, pattern };
}

/** Validate, normalize, and freeze a list of `--allow-path` patterns. */
export function freezeAllowedPaths(rawPatterns: string[]): { ok: true; allowedPaths: string[] } | { ok: false; error: string } {
  const allowedPaths: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPatterns) {
    const validated = validateAllowPathPattern(raw);
    if (!validated.ok) return validated;
    if (seen.has(validated.pattern)) continue;
    seen.add(validated.pattern);
    allowedPaths.push(validated.pattern);
  }
  return { ok: true, allowedPaths };
}

export function parseAllowedPathsEnv(raw: string | undefined): { ok: true; allowedPaths: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === "") return { ok: true, allowedPaths: [] };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      return { ok: false, error: `${ALLOWED_PATHS_ENV} must be a JSON array of strings` };
    }
    return freezeAllowedPaths(parsed);
  } catch {
    return { ok: false, error: `${ALLOWED_PATHS_ENV} is not valid JSON` };
  }
}

/**
 * Session-side allowed paths. Prefer the dedicated stamp, then provenance.
 * A malformed stamp fails closed by returning a pattern that matches nothing
 * useful and a non-empty list so enforcement stays on.
 */
export function readSessionAllowedPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return readSessionAllowedPathState(env).allowedPaths;
}

export function readSessionAllowedPathState(
  env: NodeJS.ProcessEnv = process.env
): { allowedPaths: string[]; invalid: boolean } {
  const raw = env[ALLOWED_PATHS_ENV];
  if (raw !== undefined && raw !== "") {
    const stamped = parseAllowedPathsEnv(raw);
    if (!stamped.ok) return { allowedPaths: [], invalid: true };
    if (stamped.allowedPaths.length > 0) return { allowedPaths: stamped.allowedPaths, invalid: false };
  }
  const provenanceRaw = env.PI_HARNESS_PROVENANCE;
  if (!provenanceRaw) return { allowedPaths: [], invalid: false };
  try {
    const parsed = JSON.parse(provenanceRaw) as { allowedPaths?: unknown };
    if (parsed.allowedPaths === undefined) return { allowedPaths: [], invalid: false };
    if (!Array.isArray(parsed.allowedPaths) || parsed.allowedPaths.some((item) => typeof item !== "string")) {
      return { allowedPaths: [], invalid: true };
    }
    const frozen = freezeAllowedPaths(parsed.allowedPaths as string[]);
    if (!frozen.ok) return { allowedPaths: [], invalid: true };
    return { allowedPaths: frozen.allowedPaths, invalid: false };
  } catch {
    return { allowedPaths: [], invalid: false };
  }
}

export function pathIsAllowed(relPath: string, allowedPaths: string[]): boolean {
  if (allowedPaths.length === 0) return true;
  return allowedPaths.some((pattern) => relativePathMatchesPattern(relPath, pattern));
}

export function findDisallowedPaths(touched: string[], allowedPaths: string[]): string[] {
  if (allowedPaths.length === 0) return [];
  const disallowed = new Set<string>();
  for (const path of touched) {
    if (!pathIsAllowed(path, allowedPaths)) disallowed.add(path);
  }
  return [...disallowed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv(),
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * Parse `git diff --name-status -z`. Status and paths are separate NUL fields.
 * Renames (`R*`) and copies (`C*`) contribute both source and destination.
 */
export function parseNameStatusZ(stdout: string): string[] {
  const fields = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i]!;
    if (!status) continue;
    const kind = status[0];
    if (kind === "R" || kind === "C") {
      const source = fields[++i];
      const dest = fields[++i];
      if (source) paths.push(source);
      if (dest) paths.push(dest);
      continue;
    }
    const path = fields[++i];
    if (path) paths.push(path);
  }
  return paths;
}

/**
 * Parse `git status --porcelain=v1 -z`, keeping both sides of renames/copies
 * and untracked files.
 */
export function parsePorcelainPathsZ(stdout: string): string[] {
  const fields = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (status.includes("R") || status.includes("C")) {
      const original = fields[++i];
      if (original) paths.push(original);
    }
  }
  return paths;
}

function ignoredPath(file: string, ignorePrefixes: string[]): boolean {
  const normalized = file.replace(/^\.\//, "");
  return ignorePrefixes.some((prefix) => {
    const p = prefix.replace(/^\.\//, "").replace(/\/+$/, "");
    return p.length > 0 && (normalized === p || normalized.startsWith(`${p}/`));
  });
}

function resolveHead(cwd: string): string | null {
  const head = git(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (head.status !== 0) return null;
  const sha = head.stdout.trim();
  return sha.length > 0 ? sha : null;
}

export interface CollectTouchedPathsResult {
  ok: true;
  paths: string[];
}

export interface CollectTouchedPathsError {
  ok: false;
  error: string;
}

/**
 * Complete set of paths touched between `baseCommit` and the finished tree:
 * committed diff `baseCommit..HEAD`, plus dirty/untracked working-tree paths.
 */
export function collectTouchedPaths(
  cwd: string,
  baseCommit: string,
  ignorePrefixes: string[] = []
): CollectTouchedPathsResult | CollectTouchedPathsError {
  const head = resolveHead(cwd);
  if (!head) {
    return { ok: false, error: "allowed-path check could not resolve HEAD" };
  }

  const names = new Set<string>();
  const committed = git(cwd, ["diff", "--name-status", "-z", "-M", "-C", baseCommit, head]);
  if (committed.status !== 0) {
    return { ok: false, error: "allowed-path check could not read git diff --name-status -z" };
  }
  for (const path of parseNameStatusZ(committed.stdout)) names.add(path);

  const unstaged = git(cwd, ["diff", "--name-status", "-z", "-M", "-C", "HEAD"]);
  if (unstaged.status !== 0) {
    return { ok: false, error: "allowed-path check could not read the working-tree git diff" };
  }
  for (const path of parseNameStatusZ(unstaged.stdout)) names.add(path);

  const staged = git(cwd, ["diff", "--name-status", "-z", "-M", "-C", "--cached"]);
  if (staged.status !== 0) {
    return { ok: false, error: "allowed-path check could not read the staged git diff" };
  }
  for (const path of parseNameStatusZ(staged.stdout)) names.add(path);

  const status = git(cwd, GIT_STATUS_ARGS);
  if (status.status !== 0) {
    return { ok: false, error: "allowed-path check could not read git status -z" };
  }
  for (const path of parsePorcelainPathsZ(status.stdout)) names.add(path);

  const paths = [...names].filter((path) => path.length > 0 && !ignoredPath(path, ignorePrefixes));
  return { ok: true, paths };
}

export function evaluateAllowedPaths(options: {
  cwd: string;
  baseCommit: string;
  allowedPaths: string[];
  ignorePrefixes?: string[];
}): { disallowedPaths: string[]; error?: string } {
  if (options.allowedPaths.length === 0) return { disallowedPaths: [] };
  const collected = collectTouchedPaths(options.cwd, options.baseCommit, options.ignorePrefixes ?? []);
  if (!collected.ok) {
    return { disallowedPaths: [], error: collected.error };
  }
  return { disallowedPaths: findDisallowedPaths(collected.paths, options.allowedPaths) };
}
