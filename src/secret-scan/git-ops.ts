/**
 * Detect git commit / push / hook-bypass patterns in bash commands.
 * Complements bash-analyzer with multi-statement and `git -C` / `git -c` awareness.
 */

export interface GitOpAnalysis {
  isCommit: boolean;
  isPush: boolean;
  /** True when the command invokes git at all. */
  isGit: boolean;
  hasHookBypass: boolean;
  /** Human-only escape hatch set in the command (agents must never use this). */
  setsSkipScan: boolean;
  bypassReasons: string[];
  /** Individual git subcommands found (commit, push, …). */
  subcommands: string[];
}

/** Split a shell command into top-level segments on ; | && || & */
export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];

    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      current += c;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      current += c;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i++;
        continue;
      }
      if (c === ";" || c === "|" || c === "&" || c === "\n") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += c;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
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

function stripQuotes(s: string): string {
  return s.replace(/^["']|["']$/g, "");
}

/**
 * Walk argv of a git invocation, skipping only known *global* options (-C/-c/…),
 * returning the subcommand. Must not skip commit/push options like --no-verify.
 */
function gitSubcommand(tokens: string[]): string | null {
  if (tokens.length === 0) return null;
  if (tokens[0] !== "git") return null;

  const globalsWithArg = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
    "--exec-path",
    "--super-prefix",
  ]);
  const globalsFlag = new Set([
    "--bare",
    "--no-pager",
    "--paginate",
    "-p",
    "-P",
    "--no-replace-objects",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
  ]);

  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (globalsWithArg.has(t)) {
      i += 2;
      continue;
    }
    // Compact forms: -Cpath / -ckey=value
    if (/^-C./.test(t) || /^-c./.test(t)) {
      i += 1;
      continue;
    }
    if (globalsFlag.has(t)) {
      i += 1;
      continue;
    }
    if (t === "--") {
      i += 1;
      continue;
    }
    // First non-global token is the subcommand (even if later args are dashed)
    return t.startsWith("-") ? null : t;
  }
  return null;
}

function detectBypasses(segment: string, tokens: string[]): string[] {
  const reasons: string[] = [];

  // Note: do not use \b before "--" — hyphens are non-word chars, so \b--no-verify fails after spaces.
  if (tokens.includes("--no-verify") || /(?:^|[\s])--no-verify(?:$|[\s=])/.test(segment)) {
    reasons.push("--no-verify");
  } else if (gitSubcommand(tokens) === "commit" && tokens.includes("-n")) {
    reasons.push("--no-verify (-n)");
  }

  // git -c core.hooksPath=...
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "-c" && tokens[i + 1]) {
      const kv = stripQuotes(tokens[i + 1]!);
      if (/^core\.hooksPath=/i.test(kv)) {
        reasons.push("git -c core.hooksPath=...");
      }
    }
    if (/^-ccore\.hooksPath=/i.test(t)) {
      reasons.push("git -c core.hooksPath=...");
    }
  }

  // Environment tricks: GIT_CONFIG_*, core.hooksPath via env, HUSKY=0 with intent to skip hooks
  if (/\bGIT_CONFIG_(COUNT|KEY|VALUE)/.test(segment)) {
    reasons.push("GIT_CONFIG_* env override");
  }
  if (/\bGIT_CONFIG_PARAMETERS=/.test(segment)) {
    reasons.push("GIT_CONFIG_PARAMETERS");
  }
  // `env -i` / unsetting or overriding hooks path via env prefix
  if (/\bcore\.hooksPath=/.test(segment) && !reasons.includes("git -c core.hooksPath=...")) {
    reasons.push("core.hooksPath override");
  }
  if (/\bHUSKY=0\b/.test(segment) && /\bgit\b/.test(segment) && /\b(commit|push)\b/.test(segment)) {
    reasons.push("HUSKY=0");
  }

  if (/\bPI_HARNESS_SKIP_SCAN=1\b/.test(segment) || /\bPI_HARNESS_SKIP_SCAN=true\b/i.test(segment)) {
    reasons.push("PI_HARNESS_SKIP_SCAN");
  }

  return reasons;
}

export function analyzeGitOps(command: string): GitOpAnalysis {
  const segments = splitShellSegments(command);
  let isCommit = false;
  let isPush = false;
  let isGit = false;
  let setsSkipScan = false;
  const bypassReasons: string[] = [];
  const subcommands: string[] = [];

  // Whole-command check for the human escape hatch (any segment / env prefix)
  if (/\bPI_HARNESS_SKIP_SCAN=(1|true)\b/i.test(command)) {
    setsSkipScan = true;
  }

  for (const segment of segments) {
    // Handle env PREFIX=value git ...
    const cleaned = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
    const tokens = tokenize(cleaned);
    // Also analyze original segment for env bypasses
    const envBypasses = detectBypasses(segment, tokenize(segment));
    for (const r of envBypasses) {
      if (!bypassReasons.includes(r)) bypassReasons.push(r);
    }

    // Find git token (may be after env vars already stripped)
    const gitIndex = tokens.indexOf("git");
    if (gitIndex === -1) continue;
    isGit = true;

    const gitTokens = tokens.slice(gitIndex);
    const sub = gitSubcommand(gitTokens);
    if (!sub) continue;
    subcommands.push(sub);

    if (sub === "commit") isCommit = true;
    if (sub === "push") isPush = true;

    const bypasses = detectBypasses(segment, gitTokens);
    for (const r of bypasses) {
      if (!bypassReasons.includes(r)) bypassReasons.push(r);
    }
  }

  if (setsSkipScan && !bypassReasons.includes("PI_HARNESS_SKIP_SCAN")) {
    bypassReasons.push("PI_HARNESS_SKIP_SCAN");
  }

  return {
    isCommit,
    isPush,
    isGit,
    setsSkipScan,
    hasHookBypass: bypassReasons.length > 0 && (isCommit || isPush || setsSkipScan),
    bypassReasons,
    subcommands,
  };
}
