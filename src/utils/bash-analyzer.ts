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

import {
  extractSubstitutions,
  splitCommands,
  stripEnvAssignments,
  stripHeredocBodies,
  stripShellKeywords,
  tokenize,
} from "./shell.js";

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
  "find",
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
  "which",
  "whereis",
  "type",
  "command",
  "pwd",
  "echo",
  "printf",
  "env",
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
  "curl",
  "wget",
  "jq",
  "yq",
  "xmllint",
  "xargs",
  "sort",
  "uniq",
  "cut",
  "awk",
  "test",
  "[",
  "true",
  "false",
  "read",
  "git status",
  "git diff",
  "git log",
  "git show",
  "git branch",
  "git remote",
  "git fetch",
  "git ls-files",
  "git ls-tree",
  "git rev-parse",
  "git describe",
  "git config --get",
  "git config --list",
  "npm list",
  "npm ls",
  "npm view",
  "npm info",
  "npm outdated",
  "npm audit",
  "yarn list",
  "yarn info",
  "yarn why",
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
]);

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
  "git add",
  "git commit",
  "git push",
  "git reset",
  "git revert",
  "git checkout",
  "git restore",
  "git rm",
  "git mv",
  "git clean",
  "git stash",
  "git merge",
  "git rebase",
  "git cherry-pick",
  "git pull",
  "npm install",
  "npm ci",
  "npm uninstall",
  "npm update",
  "npm init",
  "npm run",
  "npx",
  "yarn add",
  "yarn remove",
  "yarn install",
  "yarn",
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
  "make",
  "cmake",
  "docker",
  "docker-compose",
  "kubectl apply",
  "kubectl delete",
  "kubectl create",
]);

const REDIRECT_PATTERNS = [
  /\s*>\s*/,      // > file
  /\s*>>\s*/,     // >> file (append)
  /\s*2>\s*/,     // 2> file (stderr)
  /\s*&>\s*/,     // &> file (both)
  /\s*>\|/,       // >| file (clobber)
];

export interface BashAnalysis {
  isMutating: boolean;
  isReadOnly: boolean;
  referencedPaths: string[];
  reason?: string;
}

interface SegmentAnalysis {
  isMutating: boolean;
  isReadOnly: boolean;
  referencedPaths: string[];
  reason?: string;
}

/**
 * Analyze every simple command in `command` (chains, pipes, subshells,
 * command substitutions). The whole line is read-only only if every part is,
 * and mutating if any part is.
 */
export function analyzeBashCommand(command: string): BashAnalysis {
  const segments = collectSegments(command);

  if (segments.length === 0) {
    return { isMutating: false, isReadOnly: true, referencedPaths: [] };
  }

  const results = segments.map(analyzeSegment);
  const mutating = results.filter((r) => r.isMutating);
  const nonReadOnly = results.filter((r) => !r.isReadOnly);

  if (mutating.length > 0) {
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: unique(mutating.flatMap((r) => r.referencedPaths)),
      reason: unique(mutating.map((r) => r.reason ?? "")).filter(Boolean).join("; "),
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

  return { isMutating: false, isReadOnly: true, referencedPaths: [] };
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
  if (hasRedirect(segment)) {
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: extractPathsFromRedirect(segment),
      reason: "output redirection",
    };
  }

  const tokens = stripEnvAssignments(stripShellKeywords(tokenize(segment)));
  if (tokens.length === 0) {
    return { isMutating: false, isReadOnly: true, referencedPaths: [] };
  }

  const firstWord = tokens[0]!;
  const joined = tokens.join(" ");

  for (const readCmd of READ_ONLY_COMMANDS) {
    if (readCmd.includes(" ")) {
      if (joined.startsWith(readCmd + " ") || joined === readCmd) {
        return { isMutating: false, isReadOnly: true, referencedPaths: [] };
      }
    } else if (firstWord === readCmd) {
      return { isMutating: false, isReadOnly: true, referencedPaths: [] };
    }
  }

  for (const mutCmd of MUTATING_COMMANDS) {
    const matches = mutCmd.includes(" ")
      ? joined.startsWith(mutCmd + " ") || joined === mutCmd
      : firstWord === mutCmd;
    if (matches) {
      return {
        isMutating: true,
        isReadOnly: false,
        referencedPaths: extractPaths(tokens),
        reason: `mutating command: ${mutCmd}`,
      };
    }
  }

  if (isSedInPlace(tokens)) {
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: extractPaths(tokens),
      reason: "sed in-place edit",
    };
  }

  return {
    isMutating: false,
    isReadOnly: false,
    referencedPaths: extractPaths(tokens),
    reason: "unknown command (conservative: not blocked)",
  };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function hasRedirect(cmd: string): boolean {
  const withoutQuotes = removeQuotedStrings(cmd);
  return REDIRECT_PATTERNS.some((p) => p.test(withoutQuotes));
}

function removeQuotedStrings(s: string): string {
  return s
    .replace(/"[^"]*"/g, '""')
    .replace(/'[^']*'/g, "''")
    .replace(/`[^`]*`/g, "``");
}

function isSedInPlace(tokens: string[]): boolean {
  if (tokens[0] !== "sed") return false;
  return tokens.slice(1).some((t) => /^-i/.test(t) || t.startsWith("--in-place"));
}

function extractPaths(tokens: string[]): string[] {
  return unique(tokens.slice(1).filter(looksLikePath).map(normalizePath));
}

function extractPathsFromRedirect(cmd: string): string[] {
  const paths: string[] = [];

  const redirectMatches = cmd.matchAll(/(?:>>?|2>|&>)\s*([^\s;|&]+)/g);
  for (const match of redirectMatches) {
    const path = match[1];
    if (path && looksLikePath(path)) {
      paths.push(normalizePath(path));
    }
  }

  return unique(paths);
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

export function pathReferencedInCommand(command: string, protectedPath: string): boolean {
  const analysis = analyzeBashCommand(command);

  if (!analysis.isMutating) {
    return false;
  }

  for (const refPath of analysis.referencedPaths) {
    if (pathMatches(refPath, protectedPath)) {
      return true;
    }
  }

  const cmdLower = command.toLowerCase();
  const pathLower = protectedPath.toLowerCase();
  if (cmdLower.includes(pathLower.replace(/\/$/, ""))) {
    return true;
  }

  return false;
}

function pathMatches(referencedPath: string, protectedPattern: string): boolean {
  const ref = referencedPath.replace(/^\.\//, "");
  const prot = protectedPattern.replace(/^\.\//, "");

  if (prot.endsWith("/")) {
    return ref.startsWith(prot) || ref + "/" === prot || ref === prot.slice(0, -1);
  }

  if (prot.includes("*")) {
    const regex = new RegExp(
      "^" + prot.replace(/\./g, "\\.").replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*") + "$"
    );
    return regex.test(ref);
  }

  return ref === prot || ref.startsWith(prot + "/");
}
