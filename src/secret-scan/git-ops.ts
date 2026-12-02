/**
 * Detect git commit / push / hook-bypass patterns in bash commands.
 *
 * Uses the shared quote-aware shell parser (utils/shell.ts), so it sees every
 * command in chains, pipes, subshells, $(...)/backtick substitutions,
 * `sh -c` / `eval` strings and wrappers (sudo, env, nice, timeout, xargs),
 * while ignoring heredoc bodies and text inside quoted arguments such as
 * commit messages.
 */

import {
  commandName,
  extractSubstitutions,
  parseRedirects,
  splitCommands,
  stripEnvAssignments,
  stripHeredocBodies,
  stripShellKeywords,
  tokenize,
  unwrapCommand,
} from "../utils/shell.js";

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

const GIT_GLOBALS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
  "--super-prefix",
]);

/** Assignment-style tokens that change git config or skip hooks/scans. */
const ENV_BYPASSES: Array<[RegExp, string]> = [
  [/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)=/, "GIT_CONFIG_* env override"],
  [/^GIT_CONFIG_PARAMETERS=/, "GIT_CONFIG_PARAMETERS"],
  // A real assignment has no spaces; "core.hooksPath=x in docs" is message text
  [/^core\.hooksPath=\S*$/i, "core.hooksPath override"],
];

const SKIP_SCAN = /^PI_HARNESS_SKIP_SCAN=(1|true)$/i;

export function analyzeGitOps(command: string): GitOpAnalysis {
  const result: GitOpAnalysis = {
    isCommit: false,
    isPush: false,
    isGit: false,
    hasHookBypass: false,
    setsSkipScan: false,
    bypassReasons: [],
    subcommands: [],
  };
  const envReasons: string[] = [];
  let huskyOff = false;

  const addReason = (list: string[], reason: string) => {
    if (!list.includes(reason)) list.push(reason);
  };

  const visitScript = (script: string): void => {
    const { outer, inner } = extractSubstitutions(stripHeredocBodies(script));
    for (const segment of splitCommands(outer)) visitSegment(segment);
    for (const sub of inner) visitScript(sub);
  };

  const visitSegment = (segment: string): void => {
    const tokens = stripShellKeywords(tokenize(parseRedirects(segment).command));

    // Assignments anywhere (prefix, export, env args) can carry bypasses
    for (const token of tokens) {
      if (SKIP_SCAN.test(token)) result.setsSkipScan = true;
      if (token === "HUSKY=0") huskyOff = true;
      for (const [pattern, reason] of ENV_BYPASSES) {
        if (pattern.test(token)) addReason(envReasons, reason);
      }
    }

    visitCommand(stripEnvAssignments(tokens));
  };

  const visitCommand = (tokens: string[]): void => {
    if (tokens.length === 0) return;
    const name = commandName(tokens[0]!);
    const args = tokens.slice(1);

    const wrapped = unwrapCommand(name, args);
    if (wrapped?.kind === "tokens") return visitCommand(stripEnvAssignments(wrapped.tokens));
    if (wrapped?.kind === "script") return visitScript(wrapped.script);
    if (name !== "git") return;

    result.isGit = true;
    const { sub, globals, rest } = parseGit(args);
    if (!sub) return;
    result.subcommands.push(sub);

    if (sub === "commit") result.isCommit = true;
    if (sub === "push") result.isPush = true;
    if (sub !== "commit" && sub !== "push") return;

    if (rest.some((a) => a === "--no-verify" || a.startsWith("--no-verify="))) {
      addReason(result.bypassReasons, "--no-verify");
    } else if (sub === "commit" && rest.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a) && !a.startsWith("--"))) {
      addReason(result.bypassReasons, "--no-verify (-n)");
    }
    if (globals.some((g) => /^core\.hooksPath=/i.test(g))) {
      addReason(result.bypassReasons, "git -c core.hooksPath=...");
    }
  };

  visitScript(command);

  const touchesHooks = result.isCommit || result.isPush;
  if (touchesHooks) {
    for (const r of envReasons) {
      if (r === "core.hooksPath override" && result.bypassReasons.includes("git -c core.hooksPath=...")) continue;
      addReason(result.bypassReasons, r);
    }
    if (huskyOff) addReason(result.bypassReasons, "HUSKY=0");
  }
  if (result.setsSkipScan) addReason(result.bypassReasons, "PI_HARNESS_SKIP_SCAN");

  result.hasHookBypass = result.bypassReasons.length > 0 && (touchesHooks || result.setsSkipScan);
  return result;
}

/**
 * Split git argv into global `-c` config values, the subcommand, and the rest.
 * Only known *global* options are skipped, never commit/push options.
 */
function parseGit(args: string[]): { sub: string | null; globals: string[]; rest: string[] } {
  const globals: string[] = [];
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (GIT_GLOBALS_WITH_VALUE.has(a)) {
      if (a === "-c" && args[i + 1] !== undefined) globals.push(args[i + 1]!);
      i += 2;
    } else if (/^-c./.test(a)) {
      globals.push(a.slice(2));
      i += 1;
    } else if (a.startsWith("-")) {
      i += 1;
    } else {
      return { sub: a, globals, rest: args.slice(i + 1) };
    }
  }
  return { sub: null, globals, rest: [] };
}
