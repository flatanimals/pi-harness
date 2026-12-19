/**
 * Maps changed files to components based on glob patterns.
 * Uses minimatch for glob matching (Pi provides it via node_modules).
 */

import type { Component, HarnessConfigWithDefaults } from "../config/types.js";

export interface ComponentMatch {
  component: Component;
  matchedFiles: string[];
}

export function matchFilesToComponents(
  files: string[],
  config: HarnessConfigWithDefaults
): ComponentMatch[] {
  const matches = new Map<string, ComponentMatch>();

  for (const file of files) {
    for (const component of config.components) {
      if (fileMatchesComponent(file, component)) {
        const existing = matches.get(component.name);
        if (existing) {
          existing.matchedFiles.push(file);
        } else {
          matches.set(component.name, {
            component,
            matchedFiles: [file],
          });
        }
      }
    }
  }

  return Array.from(matches.values());
}

export function fileMatchesComponent(file: string, component: Component): boolean {
  for (const pattern of component.paths) {
    if (matchGlob(file, pattern)) {
      return true;
    }
  }
  return false;
}

export function matchGlob(file: string, pattern: string): boolean {
  const normalizedFile = file.startsWith("./") ? file.slice(2) : file;
  const normalizedPattern = pattern.startsWith("./") ? pattern.slice(2) : pattern;

  if (normalizedPattern.includes("**")) {
    return matchDoubleStarGlob(normalizedFile, normalizedPattern);
  }

  if (normalizedPattern.includes("*")) {
    return matchSingleStarGlob(normalizedFile, normalizedPattern);
  }

  if (normalizedPattern.endsWith("/")) {
    return normalizedFile.startsWith(normalizedPattern);
  }

  return normalizedFile === normalizedPattern || normalizedFile.startsWith(normalizedPattern + "/");
}

function matchDoubleStarGlob(file: string, pattern: string): boolean {
  const parts = pattern.split("**");

  if (parts.length === 2) {
    const [prefix, suffix] = parts;

    if (prefix && !file.startsWith(prefix.replace(/\/$/, ""))) {
      if (prefix.endsWith("/") && !file.startsWith(prefix)) {
        return false;
      }
      if (!prefix.endsWith("/") && !file.startsWith(prefix)) {
        return false;
      }
    }

    if (suffix) {
      const cleanSuffix = suffix.startsWith("/") ? suffix.slice(1) : suffix;
      if (cleanSuffix.includes("*")) {
        const remaining = prefix ? file.slice(prefix.length) : file;
        return matchSingleStarGlob(remaining.split("/").pop() ?? "", cleanSuffix);
      }
      if (cleanSuffix && !file.endsWith(cleanSuffix)) {
        return false;
      }
    }

    return true;
  }

  const regex = globToRegex(pattern);
  return regex.test(file);
}

function matchSingleStarGlob(file: string, pattern: string): boolean {
  const regex = globToRegex(pattern);
  return regex.test(file);
}

function globToRegex(pattern: string): RegExp {
  let regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "§§")
    .replace(/\*/g, "[^/]*")
    .replace(/§§/g, ".*")
    .replace(/\?/g, ".");

  return new RegExp(`^${regex}$`);
}

export function getComponentsForFiles(
  files: string[],
  config: HarnessConfigWithDefaults
): Component[] {
  const matches = matchFilesToComponents(files, config);
  return matches.map((m) => m.component);
}

export function hasChecksForComponent(component: Component): boolean {
  return !!(component.test ?? component.lint ?? component.typecheck ?? component.eval);
}

export function getComponentsWithChecks(
  files: string[],
  config: HarnessConfigWithDefaults
): Component[] {
  const components = getComponentsForFiles(files, config);
  return components.filter(hasChecksForComponent);
}
