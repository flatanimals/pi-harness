/**
 * Best-effort analysis of bash commands for the approval and protection gates.
 *
 * LIMITATIONS (documented):
 * - Cannot detect all mutations: aliases, functions, scripts, indirect paths
 * - Cannot expand variables, globs, or command substitution
 * - Assumes simple command structures; complex pipelines may be missed
 * - Shell builtins and exotic syntax may bypass detection
 *
 * This is a conservative best-effort defense, not a security boundary.
 */

import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { pathMatchesPattern } from "./path-matcher.js";
import {
  extractSubstitutions,
  parseRedirects,
  splitCommands,
  commandName,
  unwrapCommand,
  stripEnvAssignments,
  stripHeredocBodies,
  stripShellKeywords,
  tokenize,
} from "./shell.js";

/** Commands that never write files (argument-dependent tools are handled separately below). */
const READ_ONLY_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "ls",
  "ll",
  "la",
  "dir",
  "tree",
  "stat",
  "file",
  "wc",
  "diff",
  "cmp",
  "md5sum",
  "sha256sum",
  "sha1sum",
  "shasum",
  "which",
  "whereis",
  "type",
  "pwd",
  "echo",
  "printf",
  "printenv",
  "hostname",
  "whoami",
  "id",
  "uname",
  "date",
  "cal",
  "uptime",
  "ps",
  "top",
  "htop",
  "free",
  "df",
  "du",
  "lsof",
  "netstat",
  "ss",
  "ip",
  "ifconfig",
  "ping",
  "traceroute",
  "dig",
  "nslookup",
  "host",
  "jq",
  "xmllint",
  "cut",
  "tr",
  "nl",
  "tac",
  "rev",
  "column",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "seq",
  "sleep",
  "expr",
  "cd",
  "pushd",
  "popd",
  "test",
  "[",
  "true",
  "false",
  "read",
  // Shell builtins and control-flow words that do not write files on their own
  "export",
  "set",
  "unset",
  "local",
  "declare",
  "shift",
  "exit",
  "return",
  "wait",
  "for",
  "select",
  "case",
  "esac",
  "done",
  "fi",
]);

/** Multi-word read-only package-manager queries (matched as a token prefix). */
const READ_ONLY_PREFIXES = [
  "npm list",
  "npm ls",
  "npm view",
  "npm info",
  "npm outdated",
  "npm explain",
  "npm why",
  "npm config get",
  "yarn list",
  "yarn info",
  "yarn why",
  "pnpm list",
  "pnpm ls",
  "pnpm why",
  "pnpm outdated",
  "bundle list",
  "bundle show",
  "bundle info",
  "pip list",
  "pip show",
  "pip freeze",
  "go list",
  "go version",
  "cargo tree",
  "rustc --version",
  "node --version",
  "python --version",
  "ruby --version",
];

const MUTATING_COMMANDS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "chgrp",
  "ln",
  "unlink",
  "truncate",
  "shred",
  "dd",
  "install",
  "tee",
  "patch",
  "npx",
  "yarn",
  "make",
  "cmake",
  "docker",
  "docker-compose",
]);

const MUTATING_PREFIXES = [
  "npm install",
  "npm i",
  "npm ci",
  "npm uninstall",
  "npm update",
  "npm init",
  "npm run",
  "npm exec",
  "yarn add",
  "yarn remove",
  "yarn install",
  "pnpm add",
  "pnpm remove",
  "pnpm install",
  "bundle install",
  "bundle update",
  "bundle exec",
  "gem install",
  "pip install",
  "pip uninstall",
  "go get",
  "go install",
  "cargo install",
  "cargo build",
  "kubectl apply",
  "kubectl delete",
  "kubectl create",
];

export interface BashAnalysis {
  isMutating: boolean;
  isReadOnly: boolean;
  referencedPaths: string[];
  reason?: string;
}

type SegmentAnalysis = BashAnalysis;

const READ_ONLY: SegmentAnalysis = { isMutating: false, isReadOnly: true, referencedPaths: [] };

function mutating(reason: string, paths: string[] = []): SegmentAnalysis {
  return { isMutating: true, isReadOnly: false, referencedPaths: unique(paths), reason };
}

/**
 * Commands we cannot classify (interpreters, scripts, build tools) are treated
 * as mutating: a gate that is unsure should ask, not allow.
 */
function unknown(tokens: string[]): SegmentAnalysis {
  return mutating(`unrecognized command treated as mutating: ${tokens[0] ?? ""}`, extractPaths(tokens.slice(1)));
}

/**
 * Analyze every simple command in `command` (chains, pipes, subshells,
 * command substitutions). The whole line is read-only only if every part is,
 * and mutating if any part is.
 */
export function analyzeBashCommand(command: string): BashAnalysis {
  const segments = collectSegments(command);

  if (segments.length === 0) {
    return { ...READ_ONLY };
  }

  // Track simple `cd DIR` / `pushd DIR` so later relative paths resolve against it
  let dir = "";
  const results: SegmentAnalysis[] = [];
  for (const segment of segments) {
    const result = analyzeSegment(segment);
    results.push(dir ? { ...result, referencedPaths: result.referencedPaths.map((p) => resolveAgainst(dir, p)) } : result);
    const next = cdTarget(segment);
    if (next !== null) dir = next === "" ? "" : resolveAgainst(dir, next);
  }

  return combine(results);
}

/** Directory a `cd`/`pushd` segment changes to; "" for unknown targets; null if not a cd. */
function cdTarget(segment: string): string | null {
  const tokens = stripShellKeywords(tokenize(segment));
  if (tokens[0] !== "cd" && tokens[0] !== "pushd") return null;
  const target = tokens.slice(1).find((t) => !t.startsWith("-"));
  if (!target || target.startsWith("$") || target.startsWith("~")) return "";
  return target;
}

function resolveAgainst(dir: string, p: string): string {
  if (!dir || p.startsWith("/")) return p;
  return normalizePath(posix.normalize(posix.join(dir, p)));
}

function combine(results: SegmentAnalysis[]): BashAnalysis {
  const muts = results.filter((r) => r.isMutating);
  const nonReadOnly = results.filter((r) => !r.isReadOnly);

  if (muts.length > 0) {
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: unique(muts.flatMap((r) => r.referencedPaths)),
      reason: unique(muts.map((r) => r.reason ?? "")).filter(Boolean).join("; "),
    };
  }

  if (nonReadOnly.length > 0) {
    const reason = nonReadOnly[0]!.reason;
    return {
      isMutating: false,
      isReadOnly: false,
      referencedPaths: unique(nonReadOnly.flatMap((r) => r.referencedPaths)),
      ...(reason ? { reason } : {}),
    };
  }

  return { ...READ_ONLY };
}

/** Flatten a command line into simple commands, including substitutions. */
function collectSegments(command: string): string[] {
  const { outer, inner } = extractSubstitutions(stripHeredocBodies(command));
  const segments = splitCommands(outer);
  for (const sub of inner) {
    segments.push(...collectSegments(sub));
  }
  return segments;
}

function analyzeSegment(segment: string): SegmentAnalysis {
  const { command, writes } = parseRedirects(segment);
  const base = classify(stripShellKeywords(tokenize(command)));

  if (writes.length === 0) return base;
  return combine([base, mutating("output redirection", writes.map(normalizePath))]);
}

/** Classify a simple command given as tokens (quotes already removed). */
function classify(input: string[]): SegmentAnalysis {
  const tokens = stripEnvAssignments(input);
  if (tokens.length === 0) return { ...READ_ONLY };

  // `case WORD in PATTERN) cmd` and `PATTERN) cmd`: classify the command after the pattern
  if (tokens[0] === "case") {
    const pattern = tokens.findIndex((t) => t.endsWith(")"));
    return pattern >= 0 ? classify(tokens.slice(pattern + 1)) : { ...READ_ONLY };
  }
  if (tokens.length > 1 && /^[^(]*\)$/.test(tokens[0]!)) {
    return classify(tokens.slice(1));
  }

  const name = commandName(tokens[0]!);
  const args = tokens.slice(1);

  const wrapped = unwrapCommand(name, args);
  if (wrapped) {
    if (wrapped.kind === "tokens") {
      return wrapped.tokens.length === 0 ? { ...READ_ONLY } : classify(wrapped.tokens);
    }
    if (wrapped.kind === "script") return analyzeBashCommand(wrapped.script);
    return unknown(tokens);
  }

  switch (name) {
    case "git":
      return classifyGit(args);
    case "dd":
      return mutating("mutating command: dd", extractDdOutputPaths(args));
    case "find":
      return classifyFind(args);
    case "curl":
      return classifyCurl(args);
    case "wget":
      return classifyWget(args);
    case "awk":
    case "gawk":
    case "mawk":
    case "nawk":
      return classifyAwk(args);
    case "sed":
    case "gsed":
      return classifySed(args);
    case "sort":
      return hasOption(args, ["-o", "--output"])
        ? mutating("sort -o writes a file", optionValues(args, ["-o", "--output"]))
        : { ...READ_ONLY };
    case "uniq": {
      const pos = positionals(args, []);
      return pos.length >= 2 ? mutating("uniq writes its output file", [pos[1]!]) : { ...READ_ONLY };
    }
    case "yq":
      return hasOption(args, ["-i", "--inplace"]) ? mutating("yq in-place edit", extractPaths(args)) : { ...READ_ONLY };
    case "npm":
    case "pnpm":
    case "yarn":
      if (args[0] === "audit") {
        return args.includes("fix") ? mutating(`${name} audit fix`) : { ...READ_ONLY };
      }
      break;
    case "patch":
      return mutating("mutating command: patch", extractPatchWritePaths(args));
  }

  const joined = [name, ...args].join(" ");

  if (READ_ONLY_COMMANDS.has(name)) return { ...READ_ONLY };
  if (READ_ONLY_PREFIXES.some((p) => joined === p || joined.startsWith(p + " "))) return { ...READ_ONLY };

  const prefix = MUTATING_PREFIXES.find((p) => joined === p || joined.startsWith(p + " "));
  if (prefix) {
    const words = prefix.split(" ").length;
    return mutating(`mutating command: ${prefix}`, extractPaths(tokens.slice(words)));
  }
  if (MUTATING_COMMANDS.has(name)) return mutating(`mutating command: ${name}`, extractPaths(args));

  return unknown(tokens);
}

/** Non-option arguments, skipping values of options listed in `withValue`. */
function positionals(args: string[], withValue: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      if (withValue.includes(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function hasOption(args: string[], names: string[]): boolean {
  return args.some((a) => names.includes(a) || names.some((n) => n.startsWith("--") && a.startsWith(n + "=")));
}

function optionValues(args: string[], names: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (names.includes(a) && args[i + 1] !== undefined) values.push(args[i + 1]!);
    for (const n of names) {
      if (n.startsWith("--") && a.startsWith(n + "=")) values.push(a.slice(n.length + 1));
    }
  }
  return values;
}

// ---------------------------------------------------------------------------
// git

const GIT_GLOBALS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--exec-path"]);

const GIT_READ_ONLY = new Set([
  "status",
  "diff",
  "log",
  "show",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "rev-parse",
  "rev-list",
  "describe",
  "blame",
  "annotate",
  "grep",
  "shortlog",
  "cat-file",
  "merge-base",
  "show-ref",
  "for-each-ref",
  "name-rev",
  "whatchanged",
  "count-objects",
  "check-ignore",
  "check-attr",
  "var",
  "version",
  "help",
  "cherry",
  "range-diff",
  "diff-tree",
  "diff-files",
  "diff-index",
  "verify-commit",
  "verify-tag",
]);

function classifyGit(args: string[]): SegmentAnalysis {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (GIT_GLOBALS_WITH_VALUE.has(a)) {
      i += 2;
    } else if (a.startsWith("-")) {
      if (a === "--version" || a === "--help") return { ...READ_ONLY };
      i += 1;
    } else {
      break;
    }
  }

  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === undefined) return { ...READ_ONLY };

  const ro = (cond: boolean): SegmentAnalysis =>
    cond ? { ...READ_ONLY } : mutating(`mutating command: git ${sub}`, extractPaths(rest));

  if (GIT_READ_ONLY.has(sub)) return { ...READ_ONLY };

  switch (sub) {
    case "branch":
      return ro(isListing(rest, BRANCH_MUTATING_FLAGS, BRANCH_LIST_FLAGS, BRANCH_VALUE_FLAGS));
    case "tag":
      return ro(isListing(rest, TAG_MUTATING_FLAGS, TAG_LIST_FLAGS, TAG_VALUE_FLAGS));
    case "remote":
      return ro(rest.length === 0 || ["-v", "--verbose", "show", "get-url"].includes(rest[0]!));
    case "stash":
    case "worktree":
    case "notes":
      return ro(rest[0] === "list" || rest[0] === "show");
    case "reflog":
      return ro(rest.length === 0 || rest[0] === "show" || rest[0] === "exists" || rest[0]!.startsWith("-"));
    case "submodule":
      return ro(rest[0] === "status" || rest[0] === "summary");
    case "config":
      return ro(isConfigRead(rest));
    case "apply":
    case "am":
      return mutating(`mutating command: git ${sub}`, extractGitApplyWritePaths(rest));
    default:
      return mutating(`mutating command: git ${sub}`, extractPaths(rest));
  }
}

const BRANCH_MUTATING_FLAGS = ["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-f", "--force", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "-t", "--track"];
const BRANCH_LIST_FLAGS = ["-l", "--list", "--show-current"];
const BRANCH_VALUE_FLAGS = ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"];
const TAG_MUTATING_FLAGS = ["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-u", "--local-user", "-f", "--force", "-m", "--message", "-F", "--file"];
const TAG_LIST_FLAGS = ["-l", "--list", "-v", "--verify"];
const TAG_VALUE_FLAGS = ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "-n"];

/** `git branch` / `git tag`: listing unless a mutating flag or a positional name (create) is present. */
function isListing(args: string[], mutatingFlags: string[], listFlags: string[], valueFlags: string[]): boolean {
  if (hasOption(args, mutatingFlags)) return false;
  if (args.some((a) => listFlags.includes(a))) return true;
  return positionals(args, valueFlags).length === 0;
}

function isConfigRead(args: string[]): boolean {
  if (args.some((a) => a.startsWith("--get") || a === "--list" || a === "-l")) return true;
  const writes = ["--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit"];
  if (args.some((a) => writes.includes(a))) return false;
  const pos = positionals(args, ["-f", "--file", "--blob", "--type", "--default"]);
  if (pos[0] === "get" || pos[0] === "list") return true;
  if (["set", "unset", "rename-section", "remove-section", "edit"].includes(pos[0] ?? "")) return false;
  return pos.length <= 1;
}

// ---------------------------------------------------------------------------
// argument-dependent tools

const FIND_WRITE_ACTIONS = ["-delete", "-fprint", "-fprint0", "-fprintf", "-fls"];
const FIND_EXEC_ACTIONS = ["-exec", "-execdir", "-ok", "-okdir"];

function classifyFind(args: string[]): SegmentAnalysis {
  const results: SegmentAnalysis[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (FIND_WRITE_ACTIONS.includes(a)) {
      results.push(mutating(`find ${a}`, findRoots(args)));
    } else if (FIND_EXEC_ACTIONS.includes(a)) {
      const inner: string[] = [];
      let j = i + 1;
      while (j < args.length && args[j] !== ";" && args[j] !== "+") {
        inner.push(args[j]!);
        j++;
      }
      const r = classify(inner.filter((t) => t !== "{}"));
      results.push(r.isMutating ? { ...r, reason: `find ${a} ${r.reason ?? ""}`.trim() } : r);
      i = j;
    }
  }

  return results.length === 0 ? { ...READ_ONLY } : combine(results);
}

/** Starting points: leading arguments before the first expression token. */
function findRoots(args: string[]): string[] {
  const roots: string[] = [];
  for (const a of args) {
    if (a.startsWith("-") || a === "(" || a === "!") break;
    roots.push(a);
  }
  return roots.length > 0 ? roots : ["."];
}

function classifyCurl(args: string[]): SegmentAnalysis {
  const valueFlags = new Set(["-o", "--output", "-D", "--dump-header", "-c", "--cookie-jar", "--output-dir", "--trace", "--trace-ascii", "--stderr", "--libcurl", "--etag-save"]);
  const targets: string[] = [];
  let writesRemoteName = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-O" || a === "--remote-name" || a === "--remote-name-all" || a === "-J") {
      writesRemoteName = true;
    } else if (valueFlags.has(a)) {
      if (args[i + 1] !== undefined) targets.push(args[++i]!);
    } else if (a.startsWith("--") && a.includes("=") && valueFlags.has(a.slice(0, a.indexOf("=")))) {
      targets.push(a.slice(a.indexOf("=") + 1));
    } else if (/^-[a-zA-Z]{2,}/.test(a)) {
      // Short-flag cluster like -sSLo or -fsSLO
      const flags = a.slice(1);
      if (flags.includes("O")) writesRemoteName = true;
      const valueFlag = [...flags].findIndex((f) => f === "o" || f === "D" || f === "c");
      if (valueFlag >= 0) {
        const attached = flags.slice(valueFlag + 1);
        if (attached) targets.push(attached);
        else if (args[i + 1] !== undefined) targets.push(args[++i]!);
      }
    }
  }

  const fileTargets = targets.filter((t) => !isHarmlessTarget(t));
  if (writesRemoteName || fileTargets.length > 0) {
    return mutating("curl writes a file", fileTargets);
  }
  return { ...READ_ONLY };
}

function classifyWget(args: string[]): SegmentAnalysis {
  if (args.includes("--spider")) return { ...READ_ONLY };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let target: string | undefined;
    if (a === "-O" || a === "--output-document") target = args[i + 1];
    else if (a.startsWith("--output-document=")) target = a.slice("--output-document=".length);
    else if (/^-[a-zA-Z]*O/.test(a) && !a.startsWith("--")) {
      const attached = a.slice(a.indexOf("O") + 1);
      target = attached || args[i + 1];
    }
    if (target !== undefined) {
      return isHarmlessTarget(target) ? { ...READ_ONLY } : mutating("wget writes a file", [target]);
    }
  }
  return mutating("wget writes a file");
}

function classifyAwk(args: string[]): SegmentAnalysis {
  if (args.some((a, i) => a === "-i" && args[i + 1] === "inplace") || args.includes("-iinplace")) {
    return mutating("awk in-place edit", extractPaths(args));
  }
  if (args.includes("-f") || args.some((a) => a.startsWith("--file"))) {
    return mutating("awk program file (cannot inspect)");
  }
  const program = positionals(args, ["-F", "-v", "--field-separator", "--assign"])[0] ?? "";
  if (/\bsystem\s*\(/.test(program) || /\|\s*"/.test(program) || /\|&/.test(program)) {
    return mutating("awk runs a command");
  }
  if (/\bprintf?\b[^;{}]*>/.test(program)) {
    return mutating("awk writes a file");
  }
  return { ...READ_ONLY };
}

function classifySed(args: string[]): SegmentAnalysis {
  const inPlace = args.some((a) => (/^-[a-zA-Z]*i/.test(a) && !a.startsWith("--")) || a.startsWith("--in-place"));
  if (inPlace) return mutating("sed in-place edit", extractPaths(args));

  const scripts = [...optionValues(args, ["-e", "--expression"]), positionals(args, ["-e", "--expression", "-f", "--file"])[0] ?? ""];
  if (scripts.some((s) => /(?:^|[;\n}])\s*w\s+\S/.test(s) || /\/w\s+\S/.test(s))) {
    return mutating("sed w command writes a file");
  }
  return { ...READ_ONLY };
}

function isHarmlessTarget(target: string): boolean {
  return target === "-" || target.startsWith("/dev/");
}

// ---------------------------------------------------------------------------
// redirects and paths

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

/** Path-like arguments (pass arguments only, not the command name). */
function extractPaths(args: string[]): string[] {
  return unique(args.filter(looksLikePath).map(normalizePath));
}

/** `dd of=<path>` / `of=<quoted>` write targets. */
function extractDdOutputPaths(args: string[]): string[] {
  const paths: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("of=")) {
      const value = arg.slice(3).replace(/^["']|["']$/g, "");
      if (value) paths.push(normalizePath(value));
    }
  }
  return unique([...paths, ...extractPaths(args.filter((a) => !a.startsWith("if=") && !a.startsWith("of=")))]);
}

function looksLikePath(s: string): boolean {
  const cleaned = s.replace(/^["']|["']$/g, "");

  if (!cleaned) return false;
  if (cleaned.startsWith("-")) return false;
  if (cleaned.startsWith("$")) return false;
  if (/^[a-z]+:\/\//i.test(cleaned)) return false;

  if (cleaned.startsWith("/")) return true;
  if (cleaned.startsWith("./")) return true;
  if (cleaned.startsWith("../")) return true;
  if (cleaned.includes("/")) return true;
  if (/\.[a-z0-9]+$/i.test(cleaned)) return true;
  if (cleaned === "." || cleaned === "..") return true;
  if (/^[a-z0-9_-]+$/i.test(cleaned) && !READ_ONLY_COMMANDS.has(cleaned) && !MUTATING_COMMANDS.has(cleaned)) {
    return true;
  }

  return false;
}

function normalizePath(s: string): string {
  let cleaned = s.replace(/^["']|["']$/g, "");
  if (cleaned.startsWith("./")) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

/**
 * True when a mutating part of `command` references a path matching
 * `protectedPattern` (see path-matcher.ts for the matching rules).
 */
export function pathReferencedInCommand(command: string, protectedPattern: string, cwd: string = process.cwd()): boolean {
  const analysis = analyzeBashCommand(command);

  if (!analysis.isMutating) {
    return false;
  }

  // Only parsed path arguments count. A substring match on the raw command
  // would block e.g. `git add .gitignore` for the protected path `.git/`.
  return analysis.referencedPaths.some((refPath) => pathMatchesPattern(refPath, protectedPattern, cwd));
}

const PATCH_APPLY_GIT_SUBS = new Set(["apply", "am"]);

function gitSubcommand(args: string[]): string | null {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--config-env" || a === "--exec-path") {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    return a;
  }
  return null;
}

function stdinRedirectTargets(segment: string): string[] {
  const targets: string[] = [];
  const re = /(?:^|[\s;|&])<(?!<)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment))) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value) targets.push(value);
  }
  return targets;
}

function collectSimpleCommands(command: string): Array<{ name: string; args: string[]; segment: string }> {
  const found: Array<{ name: string; args: string[]; segment: string }> = [];
  const visitScript = (script: string): void => {
    const { outer, inner } = extractSubstitutions(stripHeredocBodies(script));
    for (const segment of splitCommands(outer)) {
      const parsed = parseRedirects(segment);
      const tokens = stripEnvAssignments(stripShellKeywords(tokenize(parsed.command)));
      if (tokens.length === 0) continue;
      const name = commandName(tokens[0]!);
      const args = tokens.slice(1);
      let currentName = name;
      let currentArgs = args;
      let wrapped = unwrapCommand(currentName, currentArgs);
      while (wrapped?.kind === "tokens") {
        if (wrapped.tokens.length === 0) {
          currentName = "";
          currentArgs = [];
          break;
        }
        currentName = commandName(wrapped.tokens[0]!);
        currentArgs = wrapped.tokens.slice(1);
        wrapped = unwrapCommand(currentName, currentArgs);
      }
      if (!currentName) continue;
      if (wrapped?.kind === "script") {
        visitScript(wrapped.script);
        continue;
      }
      found.push({ name: currentName, args: currentArgs, segment });
    }
    for (const sub of inner) visitScript(sub);
  };
  visitScript(command);
  return found;
}

const PATCH_VALUE_FLAGS = ["-p", "--strip", "-d", "-D", "-o", "-r", "-B", "-z", "--directory", "--output", "--reject-file"];
const GIT_APPLY_VALUE_FLAGS = ["--directory", "-p", "--exclude", "--include", "--whitespace"];

function optionValue(args: string[], names: string[]): string | undefined {
  const values = optionValues(args, names);
  if (values.length > 0) return values[values.length - 1];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    for (const n of names) {
      if (!n.startsWith("--") && a.startsWith(n) && a.length > n.length && !a.startsWith("--")) {
        return a.slice(n.length).replace(/^=/, "");
      }
    }
  }
  return undefined;
}

function extractPatchWritePaths(args: string[]): string[] {
  return unique(
    [
      ...extractPaths(args),
      ...optionValues(args, ["-o", "--output", "-d", "--directory"]),
      ...attachedShortValues(args, ["-o", "-d"]),
    ].map(normalizePath)
  );
}

function extractGitApplyWritePaths(args: string[]): string[] {
  return unique(
    [...extractPaths(args), ...optionValues(args, ["--directory"]), ...attachedDirectoryValues(args)].map(normalizePath)
  );
}

function attachedShortValues(args: string[], flags: string[]): string[] {
  const values: string[] = [];
  for (const a of args) {
    for (const flag of flags) {
      if (a.startsWith(flag) && a.length > flag.length && !a.startsWith("--")) {
        values.push(a.slice(flag.length).replace(/^=/, ""));
      }
    }
  }
  return values;
}

function attachedDirectoryValues(args: string[]): string[] {
  return args.filter((a) => a.startsWith("--directory=")).map((a) => a.slice("--directory=".length));
}

function stripLevel(args: string[]): number | null {
  const raw = optionValue(args, ["-p", "--strip"]);
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  return Number(raw);
}

function overrideCannotBeProvenSafe(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (!value || value.startsWith("$") || value.startsWith("~") || value.includes("$")) return true;
  return false;
}

function patchFilesFromCommand(name: string, args: string[], segment: string): string[] | null {
  if (name === "patch") {
    const files = [...positionals(args, PATCH_VALUE_FLAGS), ...stdinRedirectTargets(segment)];
    return files;
  }
  if (name === "git") {
    const sub = gitSubcommand(args);
    if (!sub || !PATCH_APPLY_GIT_SUBS.has(sub)) return null;
    const subIndex = args.indexOf(sub);
    const rest = subIndex >= 0 ? args.slice(subIndex + 1) : [];
    return [...positionals(rest, GIT_APPLY_VALUE_FLAGS), ...stdinRedirectTargets(segment)];
  }
  return null;
}

function patchOverrideState(
  name: string,
  args: string[]
): { strip: number | null; directory?: string; output?: string } | null {
  if (name === "patch") {
    const state: { strip: number | null; directory?: string; output?: string } = { strip: stripLevel(args) };
    const directory = optionValue(args, ["-d", "--directory"]);
    const output = optionValue(args, ["-o", "--output"]);
    if (directory !== undefined) state.directory = directory;
    if (output !== undefined) state.output = output;
    return state;
  }
  if (name === "git") {
    const sub = gitSubcommand(args);
    if (!sub || !PATCH_APPLY_GIT_SUBS.has(sub)) return null;
    const subIndex = args.indexOf(sub);
    const rest = subIndex >= 0 ? args.slice(subIndex + 1) : [];
    const state: { strip: number | null; directory?: string; output?: string } = { strip: stripLevel(rest) };
    const directory = optionValue(rest, ["--directory"]) ?? attachedDirectoryValues(rest)[0];
    if (directory !== undefined) state.directory = directory;
    return state;
  }
  return null;
}

function parsePatchTargets(contents: string): string[] {
  const targets: string[] = [];
  for (const line of contents.split(/\r?\n/)) {
    const unified = line.match(/^(?:---|\+\+\+)\s+(?:[ab]\/)?(.+?)(?:\t.*)?$/);
    if (unified?.[1] && unified[1] !== "/dev/null") {
      targets.push(unified[1].replace(/^["']|["']$/g, ""));
      continue;
    }
    const diffGit = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (diffGit) {
      targets.push(diffGit[1]!, diffGit[2]!);
    }
  }
  return unique(targets);
}

/**
 * True when `command` applies a patch whose targets cannot be proven safe
 * against `protectedPaths`. Unreadable or missing patch files fail closed.
 */
export function patchApplyBlocked(
  command: string,
  protectedPaths: string[],
  cwd: string = process.cwd()
): boolean {
  if (protectedPaths.length === 0) return false;
  for (const cmd of collectSimpleCommands(command)) {
    const files = patchFilesFromCommand(cmd.name, cmd.args, cmd.segment);
    if (files === null) continue;
    const overrides = patchOverrideState(cmd.name, cmd.args);
    if (overrides?.strip !== null && overrides?.strip !== undefined && overrides.strip !== 1) {
      return true;
    }
    if (overrideCannotBeProvenSafe(overrides?.directory) || overrideCannotBeProvenSafe(overrides?.output)) {
      return true;
    }
    if (
      overrides?.output &&
      protectedPaths.some((pattern) => pathMatchesPattern(overrides.output!, pattern, cwd))
    ) {
      return true;
    }
    if (
      overrides?.directory &&
      protectedPaths.some((pattern) => pathMatchesPattern(overrides.directory!, pattern, cwd))
    ) {
      return true;
    }
    if (files.length === 0) return true;
    for (const file of files) {
      const abs = file.startsWith("/") ? file : `${cwd}/${file}`;
      let contents: string;
      try {
        contents = readFileSync(abs, "utf-8");
      } catch {
        return true;
      }
      const targets = parsePatchTargets(contents);
      if (targets.length === 0) return true;
      const resolvedTargets = overrides?.directory
        ? targets.map((target) => (target.startsWith("/") ? target : posix.join(overrides.directory!, target)))
        : targets;
      if (
        resolvedTargets.some((target) => protectedPaths.some((pattern) => pathMatchesPattern(target, pattern, cwd)))
      ) {
        return true;
      }
    }
  }
  return false;
}
