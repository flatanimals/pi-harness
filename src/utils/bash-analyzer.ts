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

export function analyzeBashCommand(command: string): BashAnalysis {
  const trimmed = command.trim();

  if (!trimmed) {
    return { isMutating: false, isReadOnly: true, referencedPaths: [] };
  }

  if (hasRedirect(trimmed)) {
    const paths = extractPathsFromRedirect(trimmed);
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: paths,
      reason: "output redirection",
    };
  }

  const firstWord = getFirstCommand(trimmed);

  for (const readCmd of READ_ONLY_COMMANDS) {
    if (readCmd.includes(" ")) {
      if (trimmed.startsWith(readCmd + " ") || trimmed === readCmd) {
        return { isMutating: false, isReadOnly: true, referencedPaths: [] };
      }
    } else if (firstWord === readCmd) {
      return { isMutating: false, isReadOnly: true, referencedPaths: [] };
    }
  }

  for (const mutCmd of MUTATING_COMMANDS) {
    if (mutCmd.includes(" ")) {
      if (trimmed.startsWith(mutCmd + " ") || trimmed === mutCmd) {
        return {
          isMutating: true,
          isReadOnly: false,
          referencedPaths: extractPaths(trimmed),
          reason: `mutating command: ${mutCmd}`,
        };
      }
    } else if (firstWord === mutCmd) {
      return {
        isMutating: true,
        isReadOnly: false,
        referencedPaths: extractPaths(trimmed),
        reason: `mutating command: ${mutCmd}`,
      };
    }
  }

  if (isSedInPlace(trimmed)) {
    return {
      isMutating: true,
      isReadOnly: false,
      referencedPaths: extractPaths(trimmed),
      reason: "sed in-place edit",
    };
  }

  return {
    isMutating: false,
    isReadOnly: false,
    referencedPaths: extractPaths(trimmed),
    reason: "unknown command (conservative: not blocked)",
  };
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

function getFirstCommand(cmd: string): string {
  const parts = cmd.split(/[\s;|&]+/);
  return parts[0] ?? "";
}

function isSedInPlace(cmd: string): boolean {
  const sedMatch = cmd.match(/^sed\s+(.+)/);
  if (!sedMatch) return false;
  const args = sedMatch[1] ?? "";
  return /-i\b/.test(args) || /--in-place/.test(args);
}

function extractPaths(cmd: string): string[] {
  const paths: string[] = [];
  const tokens = tokenize(cmd);

  for (const token of tokens) {
    if (looksLikePath(token)) {
      paths.push(normalizePath(token));
    }
  }

  return [...new Set(paths)];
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

  return [...new Set(paths)];
}

function tokenize(cmd: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;

    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      current += c;
    } else if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      current += c;
    } else if (/\s/.test(c) && !inSingle && !inDouble) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += c;
    }
  }

  if (current) tokens.push(current);
  return tokens;
}

function looksLikePath(s: string): boolean {
  const cleaned = s.replace(/^["']|["']$/g, "");

  if (cleaned.startsWith("-")) return false;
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
