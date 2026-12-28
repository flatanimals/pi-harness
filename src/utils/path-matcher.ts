/**
 * Match file paths against protected/exempt patterns with gitignore-like rules.
 *
 * Paths are resolved against the session cwd (following symlinks) and made
 * repo-relative before matching, so `./x`, `x`, `/abs/repo/x` and a symlink
 * to `x` all match the same way.
 *
 * Pattern rules:
 * - No `/` except a trailing one (`.env`, `*.lock`, `node_modules/`):
 *   matches any path component at any depth (`a/.env`, `pkg/node_modules/x`),
 *   but not partial names (`.env` does not match `.env.example`).
 * - Contains `/` (`config/secrets/**`, `db/schema.rb`, `/build`):
 *   anchored to the repo root. A pattern matching a directory also matches
 *   everything inside it.
 * - `*` matches within one component, `**` across components, `?` one char.
 */

import { isAbsolute, posix, relative, resolve, sep, dirname, basename, join } from "node:path";
import { realpathSync } from "node:fs";

export function isPathProtected(path: string, protectedPaths: string[], cwd: string = process.cwd()): string | null {
  const target = toMatchTarget(path, cwd);
  for (const pattern of protectedPaths) {
    if (matchesTarget(target, pattern)) {
      return pattern;
    }
  }
  return null;
}

export function isPathExempt(path: string, exemptPaths: string[], cwd: string = process.cwd()): boolean {
  const target = toMatchTarget(path, cwd);
  return exemptPaths.some((pattern) => matchesTarget(target, pattern));
}

/** True when `path` matches `pattern` under the rules above. */
export function pathMatchesPattern(path: string, pattern: string, cwd: string = process.cwd()): boolean {
  return matchesTarget(toMatchTarget(path, cwd), pattern);
}

/**
 * Match a repo-relative POSIX path against a pattern without resolving the
 * filesystem. Git diffs report tree paths, including deleted files and
 * symlink names; those names are what `--allow-path` must judge.
 *
 * Paths that escape the repo (`..`, absolute) never match.
 *
 * Allow-path semantics (distinct from protected/exempt deny-list matching):
 * - Patterns are anchored to the repo root. A pattern without `/` matches
 *   only that root name (`src` matches `src`, not `lib/src/x.ts`).
 * - `*` matches within one path segment and never across `/`.
 * - `**` matches zero or more path segments.
 * - A trailing slash (`src/`) matches descendants under that directory
 *   (equivalent to `src/**`).
 * - `*` does not implicitly match subtrees of a matched directory
 *   (`src/*` matches `src/a.ts`, not `src/nested/secret.ts`).
 */
export function allowPathMatchesPattern(relPath: string, pattern: string): boolean {
  let normalized = relPath.replace(/\\/g, "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized || normalized === ".") return false;
  if (
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  ) {
    return false;
  }

  let pat = pattern.trim();
  if (!pat) return false;
  if (pat.startsWith("./")) pat = pat.slice(2);
  const directoryPrefix = pat.endsWith("/");
  if (directoryPrefix) pat = pat.slice(0, -1);
  if (!pat) return false;

  const pathSegs = normalized.split("/");
  const patSegs = directoryPrefix ? [...pat.split("/"), "**"] : pat.split("/");
  return matchAllowSegments(pathSegs, patSegs);
}

function matchAllowSegments(pathSegs: string[], patSegs: string[]): boolean {
  return matchAllowFrom(pathSegs, patSegs, 0, 0);
}

function matchAllowFrom(pathSegs: string[], patSegs: string[], pi: number, si: number): boolean {
  if (pi === patSegs.length) return si === pathSegs.length;
  const pat = patSegs[pi]!;
  if (pat === "**") {
    for (let k = si; k <= pathSegs.length; k++) {
      if (matchAllowFrom(pathSegs, patSegs, pi + 1, k)) return true;
    }
    return false;
  }
  if (si === pathSegs.length) return false;
  return matchAllowSegment(pathSegs[si]!, pat) && matchAllowFrom(pathSegs, patSegs, pi + 1, si + 1);
}

/**
 * Linear-time / O(N*M) glob match for one path segment. `*` and `?` never
 * cross `/` because callers already split on path separators. No regex, so
 * pathological patterns such as `*a*a*a*...*b` cannot backtrack.
 */
function matchAllowSegment(value: string, pattern: string): boolean {
  let s = 0;
  let p = 0;
  let star = -1;
  let match = 0;
  while (s < value.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === value[s])) {
      s++;
      p++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      match = s;
      p++;
    } else if (star !== -1) {
      p = star + 1;
      match++;
      s = match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p++;
  return p === pattern.length;
}

interface MatchTarget {
  /** Repo-relative POSIX path, or null when the path is outside the repo. */
  relative: string | null;
  /** All path components (of the relative path, or of the absolute path when outside). */
  components: string[];
}

function toMatchTarget(rawPath: string, cwd: string): MatchTarget {
  // Pi tools accept an optional leading @ on paths
  const path = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  const root = canonical(cwd);
  const absolute = canonical(isAbsolute(path) ? path : resolve(cwd, path));
  const rel = relative(root, absolute).split(sep).join("/");

  if (rel === "") {
    return { relative: ".", components: [] };
  }
  if (rel.startsWith("../") || rel === ".." || isAbsolute(rel)) {
    return { relative: null, components: absolute.split(sep).filter(Boolean) };
  }
  return { relative: rel, components: rel.split("/") };
}

/**
 * Resolve symlinks for the longest existing prefix of `p`.
 * Works when the target file does not exist yet (new writes) and on macOS
 * where `/var` is a symlink to `/private/var`.
 */
export function canonicalPath(p: string): string {
  const missing: string[] = [];
  let current = resolve(p);
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(p);
      missing.push(basename(current));
      current = parent;
    }
  }
}

function canonical(p: string): string {
  return canonicalPath(p);
}

/**
 * True when `targetPath` canonicalizes to `root` or a path inside it.
 * Relative targets resolve against `cwd`. Escapes (`..`, absolute paths
 * outside the root, and symlinks that leave the root) return false.
 */
export function isPathInsideRoot(targetPath: string, root: string, cwd: string = root): boolean {
  const path = targetPath.startsWith("@") ? targetPath.slice(1) : targetPath;
  if (!path) return false;
  const canonicalRoot = canonicalPath(root);
  const absolute = isAbsolute(path) ? path : resolve(cwd, path);
  const canonicalTarget = canonicalPath(absolute);
  const rel = relative(canonicalRoot, canonicalTarget);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function matchesTarget(target: MatchTarget, rawPattern: string): boolean {
  let pattern = rawPattern.trim();
  if (!pattern) return false;
  if (pattern.startsWith("./")) pattern = pattern.slice(2);
  if (pattern.endsWith("/")) pattern = pattern.slice(0, -1);

  const anchored = pattern.includes("/");
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  if (!pattern) return false;

  if (!anchored) {
    const re = globToRegExp(pattern);
    return target.components.some((c) => re.test(c));
  }

  if (target.relative === null) return false;

  // A pattern that matches a directory also matches everything inside it
  const re = globToRegExp(posix.normalize(pattern));
  const parts = target.components;
  for (let i = 1; i <= parts.length; i++) {
    if (re.test(parts.slice(0, i).join("/"))) return true;
  }
  return false;
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slashAfter = glob[i + 2] === "/";
        re += slashAfter ? "(?:.*/)?" : ".*";
        i += slashAfter ? 2 : 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // `dir/**` should also match `dir` itself
  re = re.replace(/\/\.\*$/, "(?:/.*)?");
  return new RegExp(`^${re}$`);
}
