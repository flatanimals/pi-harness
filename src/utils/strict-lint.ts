/**
 * Strict checks: make lint warnings fail.
 *
 * When `checks.strict` is true, the checks gate rewrites each lint command just
 * before running it, adding the linter's own "warnings are errors" flag. The
 * command stored in harness.json is not changed, so strict mode is one setting
 * that can be toggled without re-running init.
 *
 * Flags (from each tool's `--help`):
 * - ESLint:  `--max-warnings 0`   (also `next lint`, which runs ESLint)
 * - oxlint:  `--deny-warnings`
 * - Biome:   `--error-on-warnings`
 * - RuboCop: `--fail-level refactor`. Severity rises info < refactor < convention
 *            < warning < error < fatal, and RuboCop's default FailLevel is
 *            `refactor`, so this never loosens a default project. It tightens a
 *            project that raised `AllCops: FailLevel` (e.g. to `warning`), where
 *            convention offenses are reported but do not fail.
 *
 * A package-manager script (`npm run lint`) is resolved by reading the script
 * body in package.json, because npm, pnpm and bun disagree about a `--`
 * separator: npm needs one before forwarded flags, pnpm passes the `--` on to
 * the script.
 *
 * Anything not recognized (a custom script, a compound script) is left as
 * written and reported back, so nothing breaks and the caller can say so.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { commandName, tokenize } from "./shell.js";

interface Linter {
  tool: string;
  /** Words inserted at the end of the linter's own command. */
  flag: string[];
  /** True when `words` (tokens after the tool name) mean this is a lint invocation. */
  applies: (words: string[]) => boolean;
}

const LINTERS: Linter[] = [
  { tool: "eslint", flag: ["--max-warnings", "0"], applies: () => true },
  { tool: "next", flag: ["--max-warnings", "0"], applies: (words) => words[0] === "lint" },
  { tool: "oxlint", flag: ["--deny-warnings"], applies: () => true },
  { tool: "biome", flag: ["--error-on-warnings"], applies: (words) => words[0] === "lint" || words[0] === "check" },
  { tool: "rubocop", flag: ["--fail-level", "refactor"], applies: () => true },
];

const RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const EXEC_WORDS = new Set(["exec", "bundle", "dlx"]);

export interface StrictLintResult {
  /** The command to run: rewritten when a linter was recognized, otherwise the input. */
  command: string;
  /** Linters whose flag was added (a command can chain several). */
  applied: string[];
  /** Why a lint segment was left unchanged. */
  skipped: string[];
}

interface Segment {
  text: string;
  /** Separator that follows this segment in the original command ("" at the end). */
  separator: string;
}

/** Split on top-level `;`, `&&`, `||`, `|` and newlines, keeping the separators. */
function splitKeepingSeparators(command: string): Segment[] {
  const segments: Segment[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0; // parentheses, e.g. $(...)

  const push = (separator: string) => {
    segments.push({ text: current, separator });
    current = "";
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    const prev = command[i - 1];

    if (c === "\\" && !inSingle) {
      current += c + (next ?? "");
      i++;
      continue;
    }
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    if (inSingle || inDouble) {
      current += c;
      continue;
    }

    if (c === "(") depth++;
    if (c === ")") depth = Math.max(0, depth - 1);
    if (depth > 0) {
      current += c;
      continue;
    }

    if ((c === "&" && next === "&") || (c === "|" && next === "|")) {
      push(c + next);
      i++;
      continue;
    }
    if (c === "|") {
      if (prev === ">") {
        current += c; // >| clobber redirect
        continue;
      }
      push("|");
      continue;
    }
    if (c === ";" || c === "\n") {
      push(c);
      continue;
    }
    // A lone `&` is a background operator, not a separator we can safely rewrite around
    current += c;
  }
  push("");
  return segments;
}

/** Split a segment into shell words, keeping the original text of each word. */
interface Word {
  text: string;
  start: number;
  end: number;
}

function words(segment: string): Word[] {
  const out: Word[] = [];
  let i = 0;
  while (i < segment.length) {
    if (/\s/.test(segment[i]!)) {
      i++;
      continue;
    }
    const start = i;
    let inSingle = false;
    let inDouble = false;
    let depth = 0;
    while (i < segment.length) {
      const c = segment[i]!;
      if (c === "\\" && !inSingle) {
        i += 2;
        continue;
      }
      if (c === "'" && !inDouble) inSingle = !inSingle;
      else if (c === '"' && !inSingle) inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (c === "(") depth++;
        else if (c === ")") depth = Math.max(0, depth - 1);
        else if (/\s/.test(c) && depth <= 0) break;
      }
      i++;
    }
    out.push({ text: segment.slice(start, i), start, end: i });
  }
  return out;
}

/** Index of the word that names the program, skipping env assignments, grouping and runners. */
function programIndex(list: Word[]): number {
  let i = 0;
  while (i < list.length) {
    const w = commandName(tokenize(list[i]!.text)[0] ?? "");
    if (w === "{" || w === "(" || w === "!" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    if (EXEC_WORDS.has(w)) {
      // `bundle exec rubocop`, `yarn exec ...`
      i++;
      if (list[i] && commandName(list[i]!.text) === "exec") i++;
      continue;
    }
    if (RUNNERS.has(w)) {
      // `npx --no-install eslint .`, `npx -y oxlint`
      i++;
      while (i < list.length && list[i]!.text.startsWith("-")) i++;
      continue;
    }
    return i;
  }
  return -1;
}

function readScript(cwd: string, name: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8")) as { scripts?: Record<string, string> };
    const script = pkg.scripts?.[name];
    return typeof script === "string" ? script : null;
  } catch {
    return null;
  }
}

/**
 * Trailing whitespace and the closing `}` / `)` of a brace or paren group belong
 * after the inserted flag. A `)` that closes `$(...)` is part of its word and is kept.
 */
function insertionOffset(segment: string, end: number): number {
  let at = end;
  for (;;) {
    while (at > 0 && /\s/.test(segment[at - 1]!)) at--;
    if (at === 0 || !/[})]/.test(segment[at - 1]!)) return at;
    if (segment[at - 1] === ")" && closesSubstitution(segment, at - 1)) return at;
    at--;
  }
}

/** True when the `)` at `index` closes a `$(` (as opposed to a `( ... )` subshell). */
function closesSubstitution(segment: string, index: number): boolean {
  let depth = 0;
  for (let i = index; i >= 0; i--) {
    if (segment[i] === ")") depth++;
    else if (segment[i] === "(") {
      depth--;
      if (depth === 0) return segment[i - 1] === "$";
    }
  }
  return false;
}

function rewriteSegment(segment: string, cwd: string, result: { applied: string[]; skipped: string[] }): string {
  const list = words(segment);
  const p = programIndex(list);
  if (p < 0) return segment;
  const program = commandName(tokenize(list[p]!.text)[0] ?? "");
  const rest = list.slice(p + 1).map((w) => tokenize(w.text)[0] ?? w.text);

  // Package-manager script: `npm run lint`, `npm run lint --silent`, `pnpm lint`, `yarn lint`, `bun run lint`
  if (PACKAGE_MANAGERS.has(program)) {
    let s = 0;
    if (rest[s] === "run" || rest[s] === "run-script") s++;
    // skip leading options of the runner, e.g. `--silent`
    while (rest[s]?.startsWith("-")) s++;
    const scriptName = rest[s];
    if (!scriptName || scriptName.startsWith("-")) return segment;
    const body = existsSync(join(cwd, "package.json")) ? readScript(cwd, scriptName) : null;
    if (body === null) {
      result.skipped.push(`no "${scriptName}" script in package.json`);
      return segment;
    }
    if (splitKeepingSeparators(body).length > 1) {
      result.skipped.push(`"${scriptName}" script runs several commands, so flags cannot be forwarded safely`);
      return segment;
    }
    const innerResult = { applied: [] as string[], skipped: [] as string[] };
    const rewrittenBody = rewriteSegment(body, cwd, innerResult);
    if (innerResult.applied.length === 0) {
      result.skipped.push(...(innerResult.skipped.length ? innerResult.skipped : [`"${scriptName}" script is not a recognized linter`]));
      return segment;
    }
    // The flags are the words the inner rewrite added at its end
    const added = words(rewrittenBody)
      .slice(words(body).length)
      .map((w) => w.text)
      .join(" ");
    result.applied.push(...innerResult.applied);
    const separator = program === "npm" && !rest.slice(s + 1).includes("--") ? " --" : "";
    const at = insertionOffset(segment, list[list.length - 1]!.end);
    return `${segment.slice(0, at)}${separator} ${added}${segment.slice(at)}`;
  }

  const linter = LINTERS.find((l) => l.tool === program && l.applies(rest));
  if (!linter) {
    if (["prettier", "stylelint"].includes(program)) {
      result.skipped.push(`${program} has no warnings flag`);
    }
    return segment;
  }

  const option = linter.flag[0]!;
  if (rest.some((w) => w === option || w.startsWith(option + "="))) {
    return segment; // the command already sets it
  }
  result.applied.push(linter.tool);

  // Insert before a trailing redirection (`2>&1`, `>/dev/null`)
  let last = list.length - 1;
  while (last > p && /^(\d*[<>]|&>)/.test(list[last]!.text)) {
    // also drop the redirection's target word
    last--;
    if (last > p && /^(\d*[<>]|&>)$/.test(list[last]!.text)) last--;
  }
  const at = insertionOffset(segment, list[last]!.end);
  return `${segment.slice(0, at)} ${linter.flag.join(" ")}${segment.slice(at)}`;
}

export function rewriteLintCommand(command: string, cwd: string): StrictLintResult {
  const applied: string[] = [];
  const skipped: string[] = [];
  const segments = splitKeepingSeparators(command);
  const rewritten = segments
    .map((s) => rewriteSegment(s.text, cwd, { applied, skipped }) + s.separator)
    .join("");
  return { command: rewritten, applied, skipped };
}
