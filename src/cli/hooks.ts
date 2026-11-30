/**
 * Git pre-commit hook installer for secret-scan.
 *
 * - Chains existing hooks (preserves prior content)
 * - Respects core.hooksPath
 * - Idempotent (marker comments)
 * - Skipped with --no-hooks
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export const HOOK_BEGIN = "# >>> pi-harness secret-scan >>>";
export const HOOK_END = "# <<< pi-harness secret-scan <<<";

const HOOK_SNIPPET = `${HOOK_BEGIN}
# Installed by pi-harness init. Runs secret scan on staged changes.
if command -v pi-harness >/dev/null 2>&1; then
  pi-harness scan --staged || exit $?
elif [ -f "$(git rev-parse --show-toplevel)/node_modules/.bin/pi-harness" ]; then
  "$(git rev-parse --show-toplevel)/node_modules/.bin/pi-harness" scan --staged || exit $?
else
  npx --yes pi-harness scan --staged || exit $?
fi
${HOOK_END}
`;

function gitConfig(cwd: string, key: string): string | null {
  const result = spawnSync("git", ["config", "--get", key], {
    cwd,
    encoding: "utf-8",
  });
  if (result.status !== 0) return null;
  return (result.stdout ?? "").trim() || null;
}

export function resolveHooksDir(cwd: string): string {
  const hooksPath = gitConfig(cwd, "core.hooksPath");
  if (hooksPath) {
    // Relative hooksPath is relative to the git common dir / work tree
    if (hooksPath.startsWith("/")) return hooksPath;
    return join(cwd, hooksPath);
  }
  return join(cwd, ".git", "hooks");
}

export interface HookInstallResult {
  installed: boolean;
  path: string;
  chained: boolean;
  skipped: boolean;
  message: string;
}

export function installPreCommitHook(cwd: string): HookInstallResult {
  const hooksDir = resolveHooksDir(cwd);
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, "pre-commit");

  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, "utf-8");
    if (existing.includes(HOOK_BEGIN) && existing.includes(HOOK_END)) {
      return {
        installed: false,
        path: hookPath,
        chained: false,
        skipped: true,
        message: "pre-commit hook already contains pi-harness secret-scan (idempotent skip)",
      };
    }

    // Chain: append our snippet after existing content
    const chained = existing.endsWith("\n")
      ? existing + "\n" + HOOK_SNIPPET
      : existing + "\n\n" + HOOK_SNIPPET;
    const tmp = hookPath + ".pi-harness.tmp";
    writeFileSync(tmp, chained, { mode: 0o755 });
    renameSync(tmp, hookPath);
    chmodSync(hookPath, 0o755);
    return {
      installed: true,
      path: hookPath,
      chained: true,
      skipped: false,
      message: "Chained pi-harness secret-scan into existing pre-commit hook",
    };
  }

  const content = `#!/bin/sh\n${HOOK_SNIPPET}`;
  writeFileSync(hookPath, content, { mode: 0o755 });
  chmodSync(hookPath, 0o755);
  return {
    installed: true,
    path: hookPath,
    chained: false,
    skipped: false,
    message: "Installed pre-commit hook for pi-harness secret-scan",
  };
}

/** Remove the pi-harness block (for tests). */
export function uninstallPreCommitHook(cwd: string): boolean {
  const hookPath = join(resolveHooksDir(cwd), "pre-commit");
  if (!existsSync(hookPath)) return false;
  const existing = readFileSync(hookPath, "utf-8");
  if (!existing.includes(HOOK_BEGIN)) return false;
  const cleaned = existing.replace(
    new RegExp(`${HOOK_BEGIN}[\\s\\S]*?${HOOK_END}\\n?`),
    ""
  );
  if (cleaned.trim() === "#!/bin/sh" || cleaned.trim() === "") {
    writeFileSync(hookPath, "#!/bin/sh\n");
  } else {
    writeFileSync(hookPath, cleaned);
  }
  return true;
}
