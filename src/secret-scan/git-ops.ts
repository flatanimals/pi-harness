/**
 * Detect git commit / push / hook-bypass patterns in bash commands.
 *
 * Uses the shared quote-aware shell parser (utils/shell.ts), so it sees every
 * command in chains, pipes, subshells, $(...)/backtick substitutions,
 * `sh -c` / `eval` strings and wrappers (sudo, env, nice, timeout, xargs),
 * while ignoring heredoc bodies and text inside quoted arguments such as
 * commit messages.
 */

import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { spawnGitTargetEnv } from "../run/child-env.js";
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
import { canonicalPath } from "../utils/path-matcher.js";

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

    visitCommand(tokens);
  };

  const visitCommand = (tokens: string[]): void => {
    if (tokens.length === 0) return;
    const envTargeting: GitTargeting = {};
    applyGitEnvAssignments(tokens, envTargeting);
    const stripped = stripEnvAssignments(tokens);
    if (stripped.length === 0) return;
    const name = commandName(stripped[0]!);
    const args = stripped.slice(1);

    const wrapped = unwrapCommand(name, args);
    if (wrapped?.kind === "tokens") {
      applyGitEnvAssignments(args, envTargeting);
      return visitCommand(wrapped.tokens);
    }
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

export interface GitTargeting {
  /** Sequential `-C` / `-C=` directory overrides, applied in order. */
  cwdOverrides?: string[];
  gitDir?: string;
  workTree?: string;
  envGitDir?: string;
  envWorkTree?: string;
}

function pushCwdOverride(targeting: GitTargeting, value: string): void {
  targeting.cwdOverrides = [...(targeting.cwdOverrides ?? []), value];
}

function configWorkTree(entry: string): string | undefined {
  const trimmed = entry.trim();
  const match = /^(?:core\.worktree)\s*=\s*(.*)$/i.exec(trimmed);
  if (!match) return undefined;
  const value = match[1]!.replace(/^["']|["']$/g, "");
  return value || undefined;
}

/**
 * Split git argv into global `-c` config values, the subcommand, the rest,
 * and any `-C` / `--git-dir` / `--work-tree` targeting overrides.
 * Only known *global* options are skipped, never commit/push options.
 */
function parseGit(args: string[]): {
  sub: string | null;
  globals: string[];
  rest: string[];
  targeting: GitTargeting;
} {
  const globals: string[] = [];
  const targeting: GitTargeting = {};
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "-C" || a === "--git-dir" || a === "--work-tree") {
      const value = args[i + 1];
      if (value !== undefined) {
        if (a === "-C") pushCwdOverride(targeting, value);
        else if (a === "--git-dir") targeting.gitDir = value;
        else targeting.workTree = value;
      }
      i += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      pushCwdOverride(targeting, a.slice(2).replace(/^=/, ""));
      i += 1;
      continue;
    }
    if (a.startsWith("--git-dir=")) {
      targeting.gitDir = a.slice("--git-dir=".length);
      i += 1;
      continue;
    }
    if (a.startsWith("--work-tree=")) {
      targeting.workTree = a.slice("--work-tree=".length);
      i += 1;
      continue;
    }
    if (a.startsWith("-c=") && a.length > 3) {
      const entry = a.slice(3);
      globals.push(entry);
      const workTree = configWorkTree(entry);
      if (workTree) targeting.workTree = workTree;
      i += 1;
      continue;
    }
    if (GIT_GLOBALS_WITH_VALUE.has(a)) {
      if (a === "-c" && args[i + 1] !== undefined) {
        globals.push(args[i + 1]!);
        const workTree = configWorkTree(args[i + 1]!);
        if (workTree) targeting.workTree = workTree;
      }
      i += 2;
    } else if (/^-c./.test(a)) {
      const entry = a.slice(2);
      globals.push(entry);
      const workTree = configWorkTree(entry);
      if (workTree) targeting.workTree = workTree;
      i += 1;
    } else if (a.startsWith("-")) {
      i += 1;
    } else {
      return { sub: a, globals, rest: args.slice(i + 1), targeting };
    }
  }
  return { sub: null, globals, rest: [], targeting };
}

function applyGitEnvAssignments(tokens: string[], targeting: GitTargeting): void {
  for (const token of tokens) {
    if (token.startsWith("GIT_DIR=")) targeting.envGitDir = token.slice("GIT_DIR=".length);
    if (token.startsWith("GIT_WORK_TREE=")) targeting.envWorkTree = token.slice("GIT_WORK_TREE=".length);
  }
}

/** One git invocation found in a bash command string. */
export interface GitInvocation {
  sub: string;
  rest: string[];
  globals: string[];
  targeting: GitTargeting;
}

/**
 * Collect every git subcommand in `command`, using the same quote-aware walk
 * as `analyzeGitOps`. Used by ref-guard to inspect checkout/switch/push targets.
 */
export function collectGitInvocations(command: string): GitInvocation[] {
  const found: GitInvocation[] = [];

  const visitScript = (script: string): void => {
    const { outer, inner } = extractSubstitutions(stripHeredocBodies(script));
    for (const segment of splitCommands(outer)) visitSegment(segment);
    for (const sub of inner) visitScript(sub);
  };

  const visitSegment = (segment: string): void => {
    const tokens = stripShellKeywords(tokenize(parseRedirects(segment).command));
    visitCommand(tokens, {});
  };

  const visitCommand = (tokens: string[], inherited: GitTargeting): void => {
    if (tokens.length === 0) return;
    const envTargeting: GitTargeting = { ...inherited };
    applyGitEnvAssignments(tokens, envTargeting);
    const stripped = stripEnvAssignments(tokens);
    if (stripped.length === 0) return;
    const name = commandName(stripped[0]!);
    const args = stripped.slice(1);

    const wrapped = unwrapCommand(name, args);
    if (wrapped?.kind === "tokens") {
      applyGitEnvAssignments(args, envTargeting);
      return visitCommand(wrapped.tokens, envTargeting);
    }
    if (wrapped?.kind === "script") return visitScript(wrapped.script);
    if (name !== "git") return;

    const { sub, globals, rest, targeting } = parseGit(args);
    if (!sub) return;
    const mergedOverrides = [...(envTargeting.cwdOverrides ?? []), ...(targeting.cwdOverrides ?? [])];
    found.push({
      sub,
      rest,
      globals,
      targeting: {
        ...envTargeting,
        ...targeting,
        ...(mergedOverrides.length > 0 ? { cwdOverrides: mergedOverrides } : {}),
      },
    });
  };

  visitScript(command);
  return found;
}

export interface CheckoutSwitchAnalysis {
  kind: "file-restore" | "create-branch" | "switch" | "other";
  /** Branch created by `-b` / `-c` / `-B` / `-C`. */
  newBranch?: string;
  /** Branch or commit the command would switch to. */
  target?: string;
}

const CHECKOUT_CREATE_FLAGS = new Set(["-b", "-B", "--orphan"]);
const SWITCH_CREATE_FLAGS = new Set(["-c", "-C", "--create", "--force-create"]);
const CHECKOUT_VALUE_FLAGS = new Set([
  "-b",
  "-B",
  "--orphan",
  "--conflict",
  "--pathspec-from-file",
]);
const SWITCH_VALUE_FLAGS = new Set(["-c", "-C", "--create", "--force-create", "--orphan"]);

/**
 * Distinguish branch-switching checkout/switch from file restore and branch create.
 * `git checkout -- file` and `git checkout HEAD -- file` are file restores.
 */
export function analyzeCheckoutOrSwitch(sub: string, rest: string[]): CheckoutSwitchAnalysis {
  if (sub !== "checkout" && sub !== "switch") return { kind: "other" };

  const createFlags = sub === "checkout" ? CHECKOUT_CREATE_FLAGS : SWITCH_CREATE_FLAGS;
  const valueFlags = sub === "checkout" ? CHECKOUT_VALUE_FLAGS : SWITCH_VALUE_FLAGS;

  let i = 0;
  let sawDashDash = false;
  const positionals: string[] = [];
  let newBranch: string | undefined;

  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      sawDashDash = true;
      i += 1;
      break;
    }
    if (createFlags.has(a) || (sub === "switch" && (a === "--create" || a === "--force-create"))) {
      const name = rest[i + 1];
      if (name !== undefined) newBranch = name;
      i += 2;
      continue;
    }
    if (a.startsWith("--create=") || a.startsWith("--force-create=")) {
      newBranch = a.slice(a.indexOf("=") + 1);
      i += 1;
      continue;
    }
    if (valueFlags.has(a)) {
      i += 2;
      continue;
    }
    // `git switch -` / `git checkout -` means the previous branch, not a flag.
    if (a === "-") {
      positionals.push(a);
      i += 1;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    positionals.push(a);
    i += 1;
  }

  if (sawDashDash) {
    return { kind: "file-restore" };
  }
  if (newBranch !== undefined) {
    const result: CheckoutSwitchAnalysis = { kind: "create-branch", newBranch };
    return result;
  }
  if (sub === "checkout" && positionals.length === 0) {
    return { kind: "other" };
  }
  if (positionals.length > 0) {
    // `git checkout <tree-ish> <path>` without `--` is treated as a switch to
    // the tree-ish when that name is a branch; ref-guard matches protected refs.
    // A second positional without `--` is still a checkout of paths from that tree.
    if (sub === "checkout" && positionals.length > 1) {
      const restored: CheckoutSwitchAnalysis = { kind: "file-restore" };
      if (positionals[0] !== undefined) restored.target = positionals[0];
      return restored;
    }
    const switched: CheckoutSwitchAnalysis = { kind: "switch" };
    if (positionals[0] !== undefined) switched.target = positionals[0];
    return switched;
  }
  return { kind: "other" };
}

export interface PushAnalysis {
  /** True when --all / --mirror would publish every local branch. */
  pushesAllBranches: boolean;
  /** Destination branch names (without refs/heads/). Empty when pushing the current branch. */
  targets: string[];
  /** True when no refspec was given, so the current branch is the target. */
  usesCurrentBranch: boolean;
}

const PUSH_VALUE_FLAGS = new Set([
  "--repo",
  "--receive-pack",
  "--exec",
  "-o",
  "--push-option",
  "--recurse-submodules",
]);

function normalizeRefName(ref: string): string {
  let name = ref.startsWith("+") ? ref.slice(1) : ref;
  if (name.startsWith("refs/heads/")) name = name.slice("refs/heads/".length);
  if (name.startsWith("heads/")) name = name.slice("heads/".length);
  return name;
}

function destFromRefspec(spec: string): string | null {
  const cleaned = spec.startsWith("+") ? spec.slice(1) : spec;
  if (cleaned === "HEAD") return "HEAD";
  const colon = cleaned.indexOf(":");
  if (colon === -1) return normalizeRefName(cleaned);
  const dest = cleaned.slice(colon + 1);
  if (!dest) return null; // delete with empty dest is unusual; `:branch` handled below
  return normalizeRefName(dest);
}

/** Parse `git push` destinations. */
export function analyzePush(rest: string[]): PushAnalysis {
  let pushesAllBranches = false;
  const positionals: string[] = [];
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--all" || a === "--mirror" || a === "--branches") {
      pushesAllBranches = true;
      i += 1;
      continue;
    }
    if (PUSH_VALUE_FLAGS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    positionals.push(a);
    i += 1;
  }

  // First positional is the remote when a second is present, or when it looks
  // like a remote name rather than a refspec. `git push origin` uses current branch.
  let refspecs: string[] = [];
  if (positionals.length === 0) {
    refspecs = [];
  } else if (positionals.length === 1) {
    const only = positionals[0]!;
    if (only.includes(":") || only.includes("/") || only === "HEAD" || only.startsWith("refs/")) {
      refspecs = [only];
    } else {
      // remote name only
      refspecs = [];
    }
  } else {
    refspecs = positionals.slice(1);
  }

  const targets: string[] = [];
  for (const spec of refspecs) {
    const dest = destFromRefspec(spec);
    if (dest) targets.push(dest);
    else if (spec.startsWith(":") || spec.startsWith("+:")) {
      const deleted = normalizeRefName(spec.replace(/^\+?:/, ""));
      if (deleted) targets.push(deleted);
    }
  }

  return {
    pushesAllBranches,
    targets,
    usesCurrentBranch: !pushesAllBranches && targets.length === 0,
  };
}

const GIT_READ_ONLY_SUBS = new Set([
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

/** True when this git subcommand can mutate the index, work tree, or refs. */
export function isGitWriteSubcommand(sub: string, rest: string[] = []): boolean {
  if (GIT_READ_ONLY_SUBS.has(sub)) return false;
  if (sub === "stash" && (rest[0] === "list" || rest[0] === "show")) return false;
  if (sub === "branch" || sub === "tag") {
    const mutating = rest.some(
      (a) =>
        a === "-d" ||
        a === "-D" ||
        a === "--delete" ||
        a === "-m" ||
        a === "-M" ||
        a === "--move" ||
        a === "-f" ||
        a === "--force" ||
        (!a.startsWith("-") && a !== "")
    );
    return mutating;
  }
  return true;
}

export function gitInvocationHasTargetOverride(targeting: GitTargeting): boolean {
  return Boolean(
    (targeting.cwdOverrides && targeting.cwdOverrides.length > 0) ||
    targeting.gitDir ||
    targeting.workTree ||
    targeting.envGitDir ||
    targeting.envWorkTree
  );
}

function resolveMaybeRelative(base: string, value: string): string {
  return isAbsolute(value) ? value : resolve(base, value);
}

export interface ResolvedGitRepo {
  workTree: string;
  gitDir: string;
  branch: string | null;
}

/**
 * Resolve the work tree, git dir, and HEAD branch a git invocation would use.
 * Returns null when the target cannot be verified (fail closed).
 */
export function resolveGitInvocationRepo(sessionCwd: string, targeting: GitTargeting): ResolvedGitRepo | null {
  let base = sessionCwd;
  for (const override of targeting.cwdOverrides ?? []) {
    base = resolveMaybeRelative(base, override);
  }

  const gitDir = targeting.gitDir ?? targeting.envGitDir;
  const workTree = targeting.workTree ?? targeting.envWorkTree;
  const env = spawnGitTargetEnv({
    ...(gitDir ? { gitDir: resolveMaybeRelative(base, gitDir) } : {}),
    ...(workTree ? { workTree: resolveMaybeRelative(base, workTree) } : {}),
  });

  try {
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: base,
      env,
      encoding: "utf-8",
    });
    const gitDirRun = spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: base,
      env,
      encoding: "utf-8",
    });
    if (gitDirRun.status !== 0) return null;

    let resolvedWorkTree: string;
    if (top.status === 0 && (top.stdout ?? "").trim()) {
      resolvedWorkTree = canonicalPath((top.stdout ?? "").trim());
    } else if (workTree) {
      resolvedWorkTree = canonicalPath(resolveMaybeRelative(base, workTree));
    } else {
      return null;
    }

    const branchRun = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: base,
      env,
      encoding: "utf-8",
    });
    const rawBranch = branchRun.status === 0 ? (branchRun.stdout ?? "").trim() : "";
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

    return {
      workTree: resolvedWorkTree,
      gitDir: canonicalPath((gitDirRun.stdout ?? "").trim()),
      branch,
    };
  } catch {
    return null;
  }
}

/** Previous-branch aliases (`-`, `@{-1}`) cannot be resolved to a named ref. */
export function isOpaqueBranchSwitchTarget(name: string): boolean {
  return name === "-" || /^@\{-\d+\}$/.test(name);
}

/** True when `name` matches a protected ref pattern (`main` or `release/*`). */
export function refMatchesProtected(name: string, patterns: string[]): boolean {
  const normalized = normalizeRefName(name);
  if (!normalized || normalized === "HEAD") return false;
  for (const pattern of patterns) {
    if (pattern === normalized) return true;
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // keep trailing slash: "release/"
      if (normalized.startsWith(prefix) && !normalized.slice(prefix.length).includes("/")) {
        return true;
      }
    } else if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -2);
      if (normalized.startsWith(prefix)) return true;
    }
  }
  return false;
}

/** Collect branch names targeted by ref-update commands other than push/checkout/switch. */
export function analyzeRefUpdates(sub: string, rest: string[]): string[] {
  const targets: string[] = [];
  if (sub === "branch") {
    const positionals: string[] = [];
    let i = 0;
    let deleting = false;
    let moving = false;
    let forceCreate = false;
    while (i < rest.length) {
      const a = rest[i]!;
      if (a === "-d" || a === "-D" || a === "--delete") deleting = true;
      if (a === "-m" || a === "-M" || a === "--move") moving = true;
      if (a === "-f" || a === "--force") forceCreate = true;
      if (a.startsWith("-")) {
        i += 1;
        continue;
      }
      positionals.push(a);
      i += 1;
    }
    if (deleting || moving || forceCreate) targets.push(...positionals.map(normalizeRefName));
    return targets;
  }
  if (sub === "update-ref") {
    for (const a of rest) {
      if (a.startsWith("-")) continue;
      targets.push(normalizeRefName(a));
      break;
    }
    return targets;
  }
  return targets;
}
