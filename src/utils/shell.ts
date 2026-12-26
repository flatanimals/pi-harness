/**
 * Minimal, quote-aware shell parsing helpers for best-effort command analysis.
 *
 * This is NOT a full POSIX shell parser. It does not expand variables, globs,
 * aliases, or functions. It exists so the analyzers can look at every command
 * in a line (`a && b; c | d`), not just the first word.
 */

/** Placeholder left where a command substitution was removed. Never looks like a path. */
export const SUBST_PLACEHOLDER = "$__PI_SUBST__";

/**
 * Remove heredoc bodies (the data lines between `<<DELIM` and `DELIM`).
 * The operator line itself is kept so redirects/commands on it are still analyzed.
 */
export function stripHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    out.push(line);
    i++;

    for (const { delim, stripTabs } of findHeredocDelimiters(line)) {
      while (i < lines.length) {
        const body = lines[i]!;
        i++;
        const candidate = stripTabs ? body.replace(/^\t+/, "") : body;
        if (candidate === delim) break;
      }
    }
  }

  return out.join("\n");
}

function findHeredocDelimiters(line: string): Array<{ delim: string; stripTabs: boolean }> {
  const found: Array<{ delim: string; stripTabs: boolean }> = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\" && !inSingle) {
      i++;
      continue;
    }
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && line.startsWith("<<<", i)) {
      i += 2; // here-string, not a heredoc
    } else if (!inSingle && !inDouble && c === "<" && line[i + 1] === "<") {
      let j = i + 2;
      let stripTabs = false;
      if (line[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (line[j] === " " || line[j] === "\t") j++;
      let delim = "";
      while (j < line.length && !/[\s;&|<>()]/.test(line[j]!)) {
        const d = line[j]!;
        if (d === "'" || d === '"') {
          const close = line.indexOf(d, j + 1);
          if (close === -1) break;
          delim += line.slice(j + 1, close);
          j = close + 1;
          continue;
        }
        if (d === "\\") {
          j++;
          continue;
        }
        delim += d;
        j++;
      }
      if (delim) found.push({ delim, stripTabs });
      i = j - 1;
    }
  }

  return found;
}

/**
 * Pull out `$(...)`, backtick, `<(...)` and `>(...)` substitutions.
 * Returns the outer command (with placeholders) and the inner commands,
 * which callers should analyze recursively.
 */
export function extractSubstitutions(command: string): { outer: string; inner: string[] } {
  const inner: string[] = [];
  let outer = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];

    if (c === "\\" && !inSingle) {
      outer += c + (next ?? "");
      i++;
      continue;
    }
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      outer += c;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      outer += c;
      continue;
    }
    if (inSingle) {
      outer += c;
      continue;
    }

    // $(( arithmetic )) — leave alone
    if (c === "$" && next === "(" && command[i + 2] === "(") {
      const end = findClosingParen(command, i + 2);
      outer += command.slice(i, end + 1);
      i = end;
      continue;
    }

    const isDollarParen = c === "$" && next === "(";
    const isProcSubst = !inDouble && (c === "<" || c === ">") && next === "(";
    if (isDollarParen || isProcSubst) {
      const end = findClosingParen(command, i + 1);
      inner.push(command.slice(i + 2, end));
      outer += SUBST_PLACEHOLDER;
      i = end;
      continue;
    }

    if (c === "`") {
      let end = i + 1;
      while (end < command.length && command[end] !== "`") {
        if (command[end] === "\\") end++;
        end++;
      }
      inner.push(command.slice(i + 1, end));
      outer += SUBST_PLACEHOLDER;
      i = end;
      continue;
    }

    outer += c;
  }

  return { outer, inner };
}

/** Index of the `)` matching the `(` at openIndex (or end of string). */
function findClosingParen(s: string, openIndex: number): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIndex; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\" && !inSingle) {
      i++;
      continue;
    }
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return s.length - 1;
}

/**
 * Split into simple commands on `;`, `&&`, `||`, `|`, `|&`, `&` and newlines,
 * respecting quotes and escapes. `&` inside redirections (`2>&1`, `&>`, `>&2`)
 * is not a separator.
 */
export function splitCommands(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  const src = command.replace(/\\\r?\n/g, " ");

  const push = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    const next = src[i + 1];
    const prev = src[i - 1];

    if (c === "\\" && !inSingle) {
      current += c + (next ?? "");
      i++;
      continue;
    }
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
    if (inSingle || inDouble) {
      current += c;
      continue;
    }

    if (c === "&") {
      // Part of a redirection: >&, <&, &>, &>>
      if (prev === ">" || prev === "<" || next === ">") {
        current += c;
        continue;
      }
      if (next === "&") i++;
      push();
      continue;
    }
    if (c === "|") {
      // >| is a clobbering redirect, not a pipe
      if (prev === ">") {
        current += c;
        continue;
      }
      if (next === "|" || next === "&") i++;
      push();
      continue;
    }
    if (c === ";" || c === "\n") {
      if (c === ";" && next === ";") i++;
      push();
      continue;
    }

    current += c;
  }

  push();
  return segments;
}

/** Split a simple command into words, removing quotes and escapes. */
export function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;

    if (inSingle) {
      if (c === "'") inSingle = false;
      else current += c;
      continue;
    }
    if (c === "\\") {
      const next = segment[i + 1];
      if (next !== undefined) current += next;
      inToken = true;
      i++;
      continue;
    }
    if (inDouble) {
      if (c === '"') inDouble = false;
      else current += c;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      inToken = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      inToken = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
      continue;
    }
    current += c;
    inToken = true;
  }

  if (inToken) tokens.push(current);
  return tokens;
}

/** Shell grouping/keyword tokens that carry no command of their own. */
const LEADING_KEYWORDS = new Set(["(", "{", "!", "then", "do", "else", "elif", "if", "while", "until", "time"]);
const TRAILING_KEYWORDS = new Set([")", "}"]);

/** Drop leading grouping/control keywords and trailing `)`/`}`; strip `(`/`)` glued to words. */
export function stripShellKeywords(tokens: string[]): string[] {
  let start = 0;
  let end = tokens.length;
  while (start < end) {
    const t = tokens[start]!;
    if (LEADING_KEYWORDS.has(t)) {
      start++;
    } else if (t.startsWith("(") && t.length > 1) {
      tokens = [...tokens];
      tokens[start] = t.slice(1);
    } else {
      break;
    }
  }
  while (end > start && TRAILING_KEYWORDS.has(tokens[end - 1]!)) end--;
  const out = tokens.slice(start, end);
  if (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.endsWith(")") && !last.includes("(")) out[out.length - 1] = last.slice(0, -1);
  }
  return out.filter((t) => t !== "");
}

/** Leading `NAME=value` assignments before a command. */
export function stripEnvAssignments(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  return tokens.slice(i);
}

/** Redirect targets that never write a file. */
const HARMLESS_TARGET = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

export interface RedirectParse {
  /** The command with all redirections removed. */
  command: string;
  /** File targets that are written (`> f`, `>> f`, `&> f`, `2> f`, `>| f`, `<> f`, `>&file`). */
  writes: string[];
}

/**
 * Parse redirections in a simple command. fd duplication (`2>&1`, `>&2`,
 * `>&-`), `/dev/null`-style targets and input redirects (`<`, `<<`, `<<<`)
 * are not writes. Quoted `>` characters are ignored.
 */
export function parseRedirects(segment: string): RedirectParse {
  const writes: string[] = [];
  let command = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;

    if (c === "\\" && !inSingle) {
      command += c + (segment[i + 1] ?? "");
      i++;
      continue;
    }
    if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '"' && !inSingle) inDouble = !inDouble;

    if (inSingle || inDouble || c === "'" || c === '"' || (c !== ">" && c !== "<")) {
      command += c;
      continue;
    }

    // Unquoted < or >. Pull an fd number / & prefix back off the command text.
    let isWrite = c === ">";
    const prefix = /(?:^|\s)(\d+|&)$/.exec(command);
    if (prefix) command = command.slice(0, command.length - prefix[1]!.length);

    let j = i + 1;
    let dup = false;
    if (c === ">") {
      if (segment[j] === ">" || segment[j] === "|") j++;
      if (segment[j] === "&") {
        dup = true;
        j++;
      }
    } else {
      // <, <<, <<<, <&, <>
      if (segment[j] === ">") {
        isWrite = true;
        j++;
      } else {
        while (segment[j] === "<") j++;
        if (segment[j] === "-") j++;
        if (segment[j] === "&") {
          dup = true;
          j++;
        }
      }
    }

    while (segment[j] === " " || segment[j] === "\t") j++;
    const start = j;
    let q: string | null = null;
    while (j < segment.length) {
      const d = segment[j]!;
      if (q) {
        if (d === q) q = null;
      } else if (d === "'" || d === '"') {
        q = d;
      } else if (d === "\\") {
        j++;
      } else if (/[\s;&|<>()]/.test(d)) {
        break;
      }
      j++;
    }
    const target = tokenize(segment.slice(start, j))[0] ?? "";
    i = j - 1;
    command += " ";

    if (!isWrite || !target) continue;
    if (dup && /^(\d+|-)$/.test(target)) continue;
    if (HARMLESS_TARGET.test(target)) continue;
    writes.push(target);
  }

  return { command: command.replace(/\s+/g, " ").trim(), writes };
}

/** `/usr/bin/rm` -> `rm` */
export function commandName(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

export type Unwrapped =
  | { kind: "tokens"; tokens: string[] }
  | { kind: "script"; script: string }
  | { kind: "opaque" };

/**
 * Commands that run another command. Returns what they run, or null when
 * `name` is not a wrapper.
 */
export function unwrapCommand(name: string, args: string[]): Unwrapped | null {
  switch (name) {
    case "sudo":
    case "doas":
      return { kind: "tokens", tokens: skipOptions(args, ["-u", "-g", "-C", "-D", "-h", "-p", "-U", "-r", "-t"]) };
    case "env":
      return unwrapEnv(args);
    case "command":
      if (args.some((a) => a === "-v" || a === "-V")) return { kind: "tokens", tokens: [] };
      return { kind: "tokens", tokens: skipOptions(args, []) };
    case "builtin":
    case "exec":
    case "nohup":
    case "time":
      return { kind: "tokens", tokens: skipOptions(args, []) };
    case "nice":
      return { kind: "tokens", tokens: skipOptions(args, ["-n", "--adjustment"]) };
    case "stdbuf":
      return { kind: "tokens", tokens: skipOptions(args, ["-i", "-o", "-e"]) };
    case "timeout": {
      const rest = skipOptions(args, ["-s", "--signal", "-k", "--kill-after"]);
      return { kind: "tokens", tokens: rest.slice(1) }; // drop DURATION
    }
    case "xargs":
      return {
        kind: "tokens",
        tokens: skipOptions(args, ["-n", "-L", "-I", "-P", "-d", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace"]),
      };
    case "sh":
    case "bash":
    case "zsh":
    case "dash":
    case "ksh": {
      const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
      if (c >= 0 && args[c + 1] !== undefined) return { kind: "script", script: args[c + 1]! };
      return { kind: "opaque" };
    }
    case "eval":
      return { kind: "script", script: args.join(" ") };
    case "npx":
    case "pnpx":
    case "bunx":
      return unwrapPackageRunner(args);
    case "npm":
      if (args[0] === "exec" || args[0] === "x") return unwrapPackageRunner(args.slice(1));
      return null;
    case "pnpm":
    case "yarn":
      if (args[0] === "dlx") return unwrapPackageRunner(args.slice(1));
      return null;
    default:
      return null;
  }
}

const ENV_FLAGS_WITH_VALUE = new Set(["-u", "--unset"]);

const ENV_CLUSTERED_SHORT_FLAGS = /^-[a-zA-Z0-9]+$/;

function envSplitString(value: string | undefined, rest: string[]): Unwrapped {
  if (value === undefined || value === "") return { kind: "opaque" };
  return { kind: "script", script: rest.length > 0 ? `${value} ${rest.join(" ")}` : value };
}

/**
 * GNU `env` clusters short flags (`-iS`, `-0S`, `-iC`, `-iC/path`, `-iS...`).
 * `-u` consumes the rest of the cluster or the next argv as the unset name, so
 * a later `S` / `C` in that argv is not a split-string or chdir flag.
 * Returns the unwrap result when `S` or `C` is reached, otherwise null.
 */
function unwrapEnvClusteredShortFlags(arg: string, args: string[], index: number): Unwrapped | null {
  if (!/^-[a-zA-Z0-9]/.test(arg) || arg.startsWith("--")) return null;
  if (!ENV_CLUSTERED_SHORT_FLAGS.test(arg) && !/[SC]/.test(arg.slice(1))) return null;

  const body = arg.slice(1);
  for (let k = 0; k < body.length; k++) {
    const flag = body[k]!;
    if (flag === "i" || flag === "v" || flag === "0") continue;
    if (flag === "u") return null;
    if (flag === "S") {
      const inline = body.slice(k + 1);
      if (inline) return envSplitString(inline, args.slice(index + 1));
      return envSplitString(args[index + 1], args.slice(index + 2));
    }
    if (flag === "C") return { kind: "opaque" };
    return null;
  }
  return null;
}

/**
 * Unwrap `env`. `-S` / `--split-string` is an inline script; `-C` / `--chdir`
 * changes directory and cannot be proven safe here, so it is opaque.
 * Clustered short flags such as `-iS` and `-iC` are handled the same way.
 */
function unwrapEnv(args: string[]): Unwrapped {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i += 1;
      break;
    }
    if (a === "-S" || a === "--split-string") {
      return envSplitString(args[i + 1], args.slice(i + 2));
    }
    if (a.startsWith("--split-string=")) {
      return envSplitString(a.slice("--split-string=".length), args.slice(i + 1));
    }
    if (a.startsWith("-S") && a.length > 2) {
      return envSplitString(a.slice(2), args.slice(i + 1));
    }
    if (a === "-C" || a === "--chdir" || a.startsWith("--chdir=") || (a.startsWith("-C") && a.length > 2)) {
      return { kind: "opaque" };
    }
    const clustered = unwrapEnvClusteredShortFlags(a, args, i);
    if (clustered) return clustered;
    if (!a.startsWith("-") || a === "-") break;
    i += ENV_FLAGS_WITH_VALUE.has(a) ? 2 : 1;
  }
  return { kind: "tokens", tokens: stripEnvAssignments(args.slice(i)) };
}

const PACKAGE_RUNNER_FLAGS_WITH_VALUE = new Set([
  "-p",
  "--package",
  "--shell",
  "--node-options",
  "--userconfig",
  "--cache",
]);

/**
 * Unwrap `npx` / `pnpx` / `bunx` / `npm exec` / `pnpm dlx` / `yarn dlx` so
 * gates see the inner command (`npx -y npm publish` → `npm publish`).
 * `-c` / `--call` is an inline script and must not be dropped.
 */
function unwrapPackageRunner(args: string[]): Unwrapped {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") {
      i += 1;
      break;
    }
    if (!a.startsWith("-") || a === "-") break;
    if (a === "-c" || a === "--call") {
      const value = args[i + 1];
      if (value === undefined || value === "") return { kind: "opaque" };
      return { kind: "script", script: value };
    }
    if (a.startsWith("--call=")) {
      const value = a.slice("--call=".length);
      if (!value) return { kind: "opaque" };
      return { kind: "script", script: value };
    }
    if (a.startsWith("--package=")) {
      i += 1;
      continue;
    }
    if (PACKAGE_RUNNER_FLAGS_WITH_VALUE.has(a)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  const tokens = args.slice(i);
  if (tokens.length === 0) return { kind: "opaque" };
  return { kind: "tokens", tokens };
}

/** Skip leading options (and the values of options listed in `withValue`). */
export function skipOptions(args: string[], withValue: string[]): string[] {
  let i = 0;
  while (i < args.length) {
    const a = args[i]!;
    if (a === "--") return args.slice(i + 1);
    if (!a.startsWith("-") || a === "-") break;
    i += withValue.includes(a) ? 2 : 1;
  }
  return args.slice(i);
}
