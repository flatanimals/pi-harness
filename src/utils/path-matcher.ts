/**
 * Utility for matching paths against patterns (for protected-paths and exempt paths).
 */

import { matchGlob } from "./component-matcher.js";

export function isPathProtected(path: string, protectedPaths: string[]): string | null {
  const normalizedPath = path.startsWith("./") ? path.slice(2) : path;

  for (const pattern of protectedPaths) {
    if (pathMatchesPattern(normalizedPath, pattern)) {
      return pattern;
    }
  }

  return null;
}

export function isPathExempt(path: string, exemptPaths: string[]): boolean {
  const normalizedPath = path.startsWith("./") ? path.slice(2) : path;

  for (const pattern of exemptPaths) {
    if (pathMatchesPattern(normalizedPath, pattern)) {
      return true;
    }
  }

  return false;
}

function pathMatchesPattern(path: string, pattern: string): boolean {
  if (pattern.includes("*")) {
    return matchGlob(path, pattern);
  }

  if (pattern.endsWith("/")) {
    return path.startsWith(pattern) || path + "/" === pattern;
  }

  return path === pattern || path.startsWith(pattern + "/") || path.includes("/" + pattern);
}
