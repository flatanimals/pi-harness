/**
 * Launcher-owned per-task path scope for `pi-harness run --allow-path`.
 *
 * Patterns are validated and frozen at startup. Enforcement reads the
 * complete git diff with NUL-delimited output so quoting, spaces, and
 * rename pairs cannot bypass the check. `harness.json` cannot set or
 * widen this constraint.
 */

import { lstatSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";
import { spawnSync } from "node:child_process";
import { allowPathMatchesPattern } from "../utils/path-matcher.js";
import { GIT_STATUS_ARGS } from "../utils/git-status.js";
import { spawnChildEnv } from "./child-env.js";

export const ALLOWED_PATHS_ENV = "PI_HARNESS_ALLOWED_PATHS";

const CONTROL_BYTES = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;
const MAX_SYMLINK_HOPS = 40;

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
  if (trimmed.startsWith("!")) {
    return { ok: false, error: `--allow-path pattern must not start with '!' (got ${JSON.stringify(raw)})` };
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
  if (pattern.startsWith("!")) {
    return { ok: false, error: `--allow-path pattern must not start with '!' (got ${JSON.stringify(raw)})` };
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
    return { allowedPaths: [], invalid: true };
  }
}

export function pathIsAllowed(relPath: string, allowedPaths: string[]): boolean {
  if (allowedPaths.length === 0) return true;
  return allowedPaths.some((pattern) => allowPathMatchesPattern(relPath, pattern));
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

export interface PorcelainPathEntry {
  status: string;
  path: string;
  original?: string;
  untracked: boolean;
}

/**
 * Parse `git status --porcelain=v1 -z`, keeping both sides of renames/copies
 * and untracked files.
 */
export function parsePorcelainEntriesZ(stdout: string): PorcelainPathEntry[] {
  const fields = stdout.split("\0");
  const entries: PorcelainPathEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const parsed: PorcelainPathEntry = {
      status,
      path: entry.slice(3),
      untracked: status === "??",
    };
    if (status.includes("R") || status.includes("C")) {
      const original = fields[++i];
      if (original) parsed.original = original;
    }
    entries.push(parsed);
  }
  return entries;
}

export function parsePorcelainPathsZ(stdout: string): string[] {
  const paths: string[] = [];
  for (const entry of parsePorcelainEntriesZ(stdout)) {
    paths.push(entry.path);
    if (entry.original) paths.push(entry.original);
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
 * every committed path in `baseCommit..HEAD`, plus dirty/untracked working-tree
 * paths. `ignorePrefixes` applies only to untracked harness runtime artifacts.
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
  for (const entry of parsePorcelainEntriesZ(status.stdout)) {
    if (entry.untracked && ignoredPath(entry.path, ignorePrefixes)) continue;
    if (entry.path) names.add(entry.path);
    if (entry.original) names.add(entry.original);
  }

  const hidden = listHiddenIndexPaths(cwd);
  if (!hidden.ok) return hidden;
  for (const path of hidden.paths) names.add(path);

  const paths = [...names].filter((path) => path.length > 0);
  return { ok: true, paths };
}

function readWorktreeSymlinkTarget(cwd: string, relPath: string): string | null | undefined {
  try {
    const st = lstatSync(join(cwd, relPath));
    if (!st.isSymbolicLink()) return null;
    return readlinkSync(join(cwd, relPath));
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT") return null;
    return undefined;
  }
}

function readGitSymlinkTarget(cwd: string, rev: string, relPath: string): string | null | undefined {
  const listed = git(cwd, ["ls-tree", "-z", rev, "--", relPath]);
  if (listed.status !== 0) return undefined;
  const entry = listed.stdout.split("\0").find((field) => field.length > 0);
  if (!entry) return null;
  const tab = entry.indexOf("\t");
  const meta = tab >= 0 ? entry.slice(0, tab) : entry;
  const mode = meta.split(" ")[0];
  if (mode !== "120000") return null;
  const sha = meta.split(" ")[2];
  if (!sha) return undefined;
  const blob = spawnSync("git", ["cat-file", "-p", sha], {
    cwd,
    encoding: "utf-8",
    env: spawnChildEnv(),
    maxBuffer: 20 * 1024 * 1024,
  });
  if ((blob.status ?? 1) !== 0) return undefined;
  return (blob.stdout ?? "").replace(/\n$/, "");
}

function resolveSymlinkHop(
  relPath: string,
  target: string
): { ok: true; rel: string } | { ok: false } {
  if (!target || target.includes("\0")) return { ok: false };
  if (target.startsWith("/") || target.startsWith("\\") || WINDOWS_DRIVE.test(target)) {
    return { ok: false };
  }
  const dir = posix.dirname(relPath);
  const joined = posix.normalize(dir === "." ? target : `${dir}/${target}`);
  if (
    !joined ||
    joined === "." ||
    joined === ".." ||
    joined.startsWith("../") ||
    joined.startsWith("/") ||
    joined.includes("/../")
  ) {
    return { ok: false };
  }
  return { ok: true, rel: joined };
}

function followSymlinkChain(
  start: string,
  allowedPaths: string[],
  readTarget: (relPath: string) => string | null | undefined
): boolean {
  const seen = new Set<string>();
  let current = start;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    if (seen.has(current)) return true;
    seen.add(current);
    const target = readTarget(current);
    if (target === undefined) return true;
    if (target === null) return false;
    const resolved = resolveSymlinkHop(current, target);
    if (!resolved.ok) return true;
    if (!pathIsAllowed(resolved.rel, allowedPaths)) return true;
    current = resolved.rel;
  }
  return true;
}

/**
 * True when `relPath` is a symlink whose target is absolute, escapes the
 * repo, loops, or resolves outside `allowedPaths` in either the committed
 * `HEAD` tree or the worktree. The two views are checked independently so a
 * regular worktree file cannot hide a committed escaping symlink.
 */
export function symlinkTargetDisallowed(
  cwd: string,
  relPath: string,
  allowedPaths: string[],
  head?: string
): boolean {
  const rev = head ?? "HEAD";
  if (followSymlinkChain(relPath, allowedPaths, (path) => readGitSymlinkTarget(cwd, rev, path))) {
    return true;
  }
  if (followSymlinkChain(relPath, allowedPaths, (path) => readWorktreeSymlinkTarget(cwd, path))) {
    return true;
  }
  return false;
}

function isHiddenIndexTag(tag: string): boolean {
  if (tag === "S" || tag === "?") return true;
  return tag.length === 1 && tag !== tag.toUpperCase();
}

/**
 * Paths marked assume-unchanged (lowercase `ls-files -v` tag) or
 * skip-worktree (`S`). Those bits hide worktree edits from status/diff.
 */
export function listHiddenIndexPaths(
  cwd: string
): { ok: true; paths: string[] } | { ok: false; error: string } {
  const listed = git(cwd, ["ls-files", "-v", "-z"]);
  if (listed.status !== 0) {
    return { ok: false, error: "allowed-path check could not read git ls-files -v -z" };
  }
  const paths: string[] = [];
  for (const entry of listed.stdout.split("\0")) {
    if (entry.length < 3) continue;
    const tag = entry[0]!;
    const path = entry[1] === " " ? entry.slice(2) : entry.slice(1);
    if (path && isHiddenIndexTag(tag)) paths.push(path);
  }
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
  const head = resolveHead(options.cwd) ?? undefined;
  const disallowed = new Set(findDisallowedPaths(collected.paths, options.allowedPaths));
  for (const path of collected.paths) {
    if (symlinkTargetDisallowed(options.cwd, path, options.allowedPaths, head)) {
      disallowed.add(path);
    }
  }
  return { disallowedPaths: [...disallowed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}
