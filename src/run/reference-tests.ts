/**
 * Launcher-owned immutable reference tests for `pi-harness run`.
 *
 * The suite definition and every overlay file are read and frozen before the
 * agent starts. Handoff never re-reads those bytes from agent-writable paths.
 * Verification runs in an ephemeral detached worktree so the agent branch
 * stays free of reference files.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import type { CheckCommand, ReferenceTestsConfig } from "../config/types.js";
import { isPathInsideRoot } from "../utils/path-matcher.js";
import { canonicalJson } from "./provenance.js";
import { spawnChildEnv } from "./child-env.js";
import {
  bootstrapWorktreeNodeModules,
  createDetachedVerificationWorktree,
} from "./worktree.js";

export interface FrozenReferenceFile {
  dest: string;
  bytes: Buffer;
}

export interface FrozenReferenceSuite {
  files: FrozenReferenceFile[];
  commands: CheckCommand[];
  sha256: string;
}

export interface ReferenceTestRecord {
  command: string;
  success: boolean;
  error?: string;
}

export interface ReferenceTestRunResult {
  ran: ReferenceTestRecord[];
  failed: ReferenceTestRecord[];
}

export interface ResolveReferenceSuiteOptions {
  repoRoot: string;
  config?: ReferenceTestsConfig;
  cli?: {
    suitePath?: string;
    dir?: string;
    commands: string[];
    timeoutMs?: number;
  };
}

const DEFAULT_TIMEOUT_MS = 300_000;

function posixRel(path: string): string {
  return path.split(sep).join("/");
}

function gitComponent(path: string): boolean {
  return posixRel(path)
    .split("/")
    .some((part) => part === ".git");
}

/**
 * Overlay destinations must be relative, stay inside the verification tree,
 * and never target `.git`.
 */
export function validateOverlayDest(dest: string): string | null {
  const raw = dest.trim();
  if (!raw) return "overlay path is empty";
  if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
    return `overlay path must be relative: ${dest}`;
  }
  const normalized = posixRel(raw).replace(/^\.\//, "");
  if (!normalized || normalized === "." || normalized === "..") {
    return `overlay path is not a file inside the verification tree: ${dest}`;
  }
  const parts = normalized.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return `overlay path escapes the verification tree: ${dest}`;
  }
  if (gitComponent(normalized)) {
    return `overlay path must not target .git: ${dest}`;
  }
  return null;
}

function readRegularFile(absPath: string, label: string): { ok: true; bytes: Buffer } | { ok: false; error: string } {
  if (!existsSync(absPath)) return { ok: false, error: `reference file not found: ${label}` };
  let stat;
  try {
    stat = lstatSync(absPath);
  } catch (err) {
    return { ok: false, error: `failed to stat ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, error: `reference source must not be a symlink: ${label}` };
  }
  if (!stat.isFile()) return { ok: false, error: `reference source is not a file: ${label}` };
  try {
    return { ok: true, bytes: readFileSync(absPath) };
  } catch (err) {
    return { ok: false, error: `failed to read ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function collectDirFiles(
  dir: string,
  root: string,
  prefix: string,
  out: Map<string, Buffer>
): string | null {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return `failed to read reference dir ${dir}: ${err instanceof Error ? err.message : String(err)}`;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const dest = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      return `reference dir must not contain symlinks: ${dest}`;
    }
    if (entry.isDirectory()) {
      if (!isPathInsideRoot(abs, root, root)) {
        return `reference dir entry escapes the suite root: ${dest}`;
      }
      const nested = collectDirFiles(abs, root, dest, out);
      if (nested) return nested;
      continue;
    }
    if (!entry.isFile()) return `reference dir entry is not a file: ${dest}`;
    const destError = validateOverlayDest(dest);
    if (destError) return destError;
    const read = readRegularFile(abs, dest);
    if (!read.ok) return read.error;
    if (out.has(dest)) return `duplicate overlay path: ${dest}`;
    out.set(dest, read.bytes);
  }
  return null;
}

function resolveSourcePath(source: string, baseDir: string): string {
  return isAbsolute(source) ? source : resolve(baseDir, source);
}

function loadManifest(path: string): { ok: true; config: ReferenceTestsConfig; baseDir: string } | { ok: false; error: string } {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read reference suite ${path}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `invalid JSON in reference suite ${path}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: `reference suite ${path} must be an object` };
  }
  const record = parsed as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => key !== "dir" && key !== "files" && key !== "commands");
  if (extra.length > 0) return { ok: false, error: `unknown reference suite property "${extra[0]}"` };
  const config: ReferenceTestsConfig = { commands: [] };
  if (record.dir !== undefined) {
    if (typeof record.dir !== "string" || record.dir.length === 0) {
      return { ok: false, error: "reference suite dir must be a non-empty string" };
    }
    config.dir = record.dir;
  }
  if (record.files !== undefined) {
    if (typeof record.files !== "object" || record.files === null || Array.isArray(record.files)) {
      return { ok: false, error: "reference suite files must be an object map" };
    }
    const files: Record<string, string> = {};
    for (const [dest, source] of Object.entries(record.files as Record<string, unknown>)) {
      if (typeof source !== "string" || source.length === 0) {
        return { ok: false, error: `reference suite files["${dest}"] must be a non-empty string` };
      }
      files[dest] = source;
    }
    config.files = files;
  }
  if (!Array.isArray(record.commands) || record.commands.length === 0) {
    return { ok: false, error: "reference suite commands must be a non-empty array" };
  }
  const commands: CheckCommand[] = [];
  for (const [index, item] of record.commands.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: `reference suite commands[${index}] must be an object` };
    }
    const cmd = item as Record<string, unknown>;
    if (typeof cmd.command !== "string" || cmd.command.length === 0) {
      return { ok: false, error: `reference suite commands[${index}].command must be a non-empty string` };
    }
    const command: CheckCommand = { command: cmd.command };
    if (cmd.timeout !== undefined) {
      if (typeof cmd.timeout !== "number" || !Number.isInteger(cmd.timeout) || cmd.timeout < 1000) {
        return { ok: false, error: `reference suite commands[${index}].timeout must be an integer >= 1000` };
      }
      command.timeout = cmd.timeout;
    }
    commands.push(command);
  }
  config.commands = commands;
  return { ok: true, config, baseDir: dirname(resolve(path)) };
}

export function hashFrozenReferenceSuite(files: FrozenReferenceFile[], commands: CheckCommand[]): string {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => (a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : 0));
  for (const file of sorted) {
    hash.update(file.dest);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  hash.update(canonicalJson(commands));
  hash.update("\0");
  return hash.digest("hex");
}

function freezeDefinition(
  definition: ReferenceTestsConfig,
  pathBase: string
): { ok: true; suite: FrozenReferenceSuite } | { ok: false; error: string } {
  if (!definition.commands || definition.commands.length === 0) {
    return { ok: false, error: "reference tests require at least one command" };
  }
  const files = new Map<string, Buffer>();
  if (definition.dir) {
    const dir = resolveSourcePath(definition.dir, pathBase);
    if (!existsSync(dir)) return { ok: false, error: `reference dir not found: ${definition.dir}` };
    let stat;
    try {
      stat = lstatSync(dir);
    } catch (err) {
      return { ok: false, error: `failed to stat reference dir: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, error: `reference dir must be a real directory: ${definition.dir}` };
    }
    const walkError = collectDirFiles(dir, dir, "", files);
    if (walkError) return { ok: false, error: walkError };
  }
  if (definition.files) {
    for (const [dest, source] of Object.entries(definition.files)) {
      const destError = validateOverlayDest(dest);
      if (destError) return { ok: false, error: destError };
      const normalized = posixRel(dest).replace(/^\.\//, "");
      if (files.has(normalized)) return { ok: false, error: `duplicate overlay path: ${normalized}` };
      const abs = resolveSourcePath(source, pathBase);
      const read = readRegularFile(abs, source);
      if (!read.ok) return read;
      files.set(normalized, read.bytes);
    }
  }
  const frozenFiles = [...files.entries()]
    .map(([dest, bytes]) => ({ dest, bytes: Buffer.from(bytes) }))
    .sort((a, b) => (a.dest < b.dest ? -1 : a.dest > b.dest ? 1 : 0));
  const commands = definition.commands.map((cmd) => ({
    command: cmd.command,
    ...(cmd.timeout !== undefined ? { timeout: cmd.timeout } : {}),
  }));
  return {
    ok: true,
    suite: {
      files: frozenFiles,
      commands,
      sha256: hashFrozenReferenceSuite(frozenFiles, commands),
    },
  };
}

/**
 * Resolve CLI flags over trusted config and freeze every overlay byte.
 * Untrusted repo config must already have been stripped before this call.
 */
export function freezeReferenceSuite(
  options: ResolveReferenceSuiteOptions
):
  | { ok: true; suite: FrozenReferenceSuite | null; definition: ReferenceTestsConfig | null }
  | { ok: false; error: string } {
  const cli = options.cli;
  const cliSuite = Boolean(cli?.suitePath);
  const cliInline = Boolean(cli?.dir) || (cli?.commands.length ?? 0) > 0 || cli?.timeoutMs !== undefined;
  if (cliSuite && cliInline) {
    return { ok: false, error: "Pass either --reference-suite or --reference-dir/--reference-command, not both" };
  }
  if (cli?.dir && (cli.commands.length ?? 0) === 0) {
    return { ok: false, error: "--reference-dir requires at least one --reference-command" };
  }
  if (cli?.timeoutMs !== undefined && (cli.commands.length ?? 0) === 0 && !cli.dir && !cli.suitePath) {
    return { ok: false, error: "--reference-timeout requires --reference-command or --reference-suite" };
  }

  if (cli?.suitePath) {
    const loaded = loadManifest(cli.suitePath);
    if (!loaded.ok) return loaded;
    const frozen = freezeDefinition(loaded.config, loaded.baseDir);
    if (!frozen.ok) return frozen;
    return { ok: true, suite: frozen.suite, definition: loaded.config };
  }

  if (cliInline && cli) {
    const commands = cli.commands.map((command) => ({
      command,
      ...(cli.timeoutMs !== undefined ? { timeout: cli.timeoutMs } : {}),
    }));
    if (commands.length === 0) {
      return { ok: false, error: "reference tests require at least one command" };
    }
    const definition: ReferenceTestsConfig = { commands };
    if (cli.dir) definition.dir = cli.dir;
    const frozen = freezeDefinition(definition, options.repoRoot);
    if (!frozen.ok) return frozen;
    return { ok: true, suite: frozen.suite, definition };
  }

  if (!options.config) return { ok: true, suite: null, definition: null };
  const frozen = freezeDefinition(options.config, options.repoRoot);
  if (!frozen.ok) return frozen;
  return { ok: true, suite: frozen.suite, definition: options.config };
}

function overlayFrozenFiles(
  worktreePath: string,
  files: FrozenReferenceFile[]
): { ok: true } | { ok: false; error: string } {
  for (const file of files) {
    const destError = validateOverlayDest(file.dest);
    if (destError) return { ok: false, error: destError };
    const abs = resolve(worktreePath, file.dest);
    if (!isPathInsideRoot(abs, worktreePath, worktreePath)) {
      return { ok: false, error: `overlay path escapes the verification tree: ${file.dest}` };
    }
    const parent = dirname(abs);
    if (!isPathInsideRoot(parent, worktreePath, worktreePath)) {
      return { ok: false, error: `overlay parent escapes the verification tree: ${file.dest}` };
    }
    mkdirSync(parent, { recursive: true });
    if (!isPathInsideRoot(parent, worktreePath, worktreePath)) {
      return { ok: false, error: `overlay parent escapes the verification tree: ${file.dest}` };
    }
    try {
      const existing = lstatSync(abs);
      if (existing.isSymbolicLink()) {
        if (!isPathInsideRoot(abs, worktreePath, worktreePath)) {
          return { ok: false, error: `overlay path is a symlink escaping the verification tree: ${file.dest}` };
        }
        unlinkSync(abs);
      } else if (existing.isDirectory()) {
        return { ok: false, error: `overlay path is a directory: ${file.dest}` };
      }
    } catch {
      // Destination does not exist yet.
    }
    writeFileSync(abs, file.bytes);
    if (!isPathInsideRoot(abs, worktreePath, worktreePath)) {
      return { ok: false, error: `overlay path escapes the verification tree: ${file.dest}` };
    }
  }
  return { ok: true };
}

function commandError(ran: ReturnType<typeof spawnSync>): string | undefined {
  if (ran.error) return ran.error.message;
  if ((ran.status ?? 1) === 0) return undefined;
  const output = `${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim();
  return output ? output.slice(0, 500) : `exit ${ran.status ?? 1}`;
}

/**
 * Run frozen reference tests against `commit` in an ephemeral detached
 * worktree. The agent's worktree and branch are never modified.
 */
export function runFrozenReferenceTests(options: {
  repoRoot: string;
  commit: string;
  suite: FrozenReferenceSuite;
  defaultTimeoutMs?: number;
}): ReferenceTestRunResult {
  const created = createDetachedVerificationWorktree(options.repoRoot, options.commit);
  if (!created.ok) {
    const failed: ReferenceTestRecord = {
      command: "(verification worktree)",
      success: false,
      error: created.error,
    };
    return { ran: [failed], failed: [failed] };
  }

  const { worktree } = created;
  try {
    bootstrapWorktreeNodeModules(options.repoRoot, worktree.path);
    const overlay = overlayFrozenFiles(worktree.path, options.suite.files);
    if (!overlay.ok) {
      const failed: ReferenceTestRecord = {
        command: "(overlay)",
        success: false,
        error: overlay.error,
      };
      return { ran: [failed], failed: [failed] };
    }

    const ran: ReferenceTestRecord[] = [];
    const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    for (const cmd of options.suite.commands) {
      const result = spawnSync("sh", ["-c", cmd.command], {
        cwd: worktree.path,
        encoding: "utf-8",
        timeout: cmd.timeout ?? defaultTimeout,
        env: spawnChildEnv({ includeProviderKeys: false }),
      });
      const error = commandError(result);
      ran.push({
        command: cmd.command,
        success: error === undefined,
        ...(error !== undefined ? { error } : {}),
      });
    }
    return { ran, failed: ran.filter((row) => !row.success) };
  } finally {
    worktree.cleanup();
  }
}

export function agentHeadCommit(worktreePath: string): string | null {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: worktreePath,
    encoding: "utf-8",
    env: spawnChildEnv({ includeProviderKeys: false }),
  });
  if (result.status !== 0) return null;
  const sha = (result.stdout ?? "").trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}

