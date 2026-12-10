/**
 * Git pre-commit hook installer for secret-scan.
 *
 * - Chains existing hooks (preserves prior content)
 * - Respects core.hooksPath
 * - Idempotent (marker comments)
 * - Skipped with --no-hooks
 *
 * SECURITY: never falls back to bare `npx pi-harness` (that resolves the
 * unrelated public npm package). Prefer local node_modules/.bin, then PATH.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { delimiter, join, sep } from "node:path";
import { spawnSync } from "node:child_process";

export const HOOK_BEGIN = "# >>> pi-harness secret-scan >>>";
export const HOOK_END = "# <<< pi-harness secret-scan <<<";

/** True when an installed hook still invokes the insecure public-npm fallback. */
export function hookContainsInsecureNpxFallback(content: string): boolean {
  // Match a real command invocation, not comments or `npx github:…`.
  return /^\s*npx\s+(--yes\s+)?pi-harness\b/m.test(content);
}

/** Exported for tests — must never contain a bare npx invocation of the public package name. */
export const HOOK_SNIPPET = `${HOOK_BEGIN}
# Installed by pi-harness init. Runs secret scan on staged changes.
# Prefer local node_modules/.bin, then PATH. Never invoke the public npm name via npx
# (that package is unrelated to @flatanimals/pi-harness).
if [ "\${PI_HARNESS_SKIP_SCAN:-}" = "1" ]; then
  echo "WARNING: PI_HARNESS_SKIP_SCAN=1 — skipping pi-harness secret-scan (human escape hatch only)." >&2
  echo "WARNING: Do not use this from an agent. Rotate any secrets if you proceed." >&2
else
  _pi_harness_bin=""
  _repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "\$_repo_root" ] && [ -x "\$_repo_root/node_modules/.bin/pi-harness" ]; then
    _pi_harness_bin="\$_repo_root/node_modules/.bin/pi-harness"
  elif command -v pi-harness >/dev/null 2>&1; then
    _pi_harness_bin="$(command -v pi-harness)"
  fi
  if [ -z "\$_pi_harness_bin" ]; then
    echo "pi-harness secret-scan: pi-harness not found." >&2
    echo "Install it from GitHub source. Clone it, install its dependencies, and link it globally" >&2
    echo "(keep the clone; the global command links to it):" >&2
    echo "  git clone https://github.com/flatanimals/pi-harness.git" >&2
    echo "  npm ci --omit=dev --prefix pi-harness" >&2
    echo "  npm install -g ./pi-harness" >&2
    echo "Or in a Node project with a package.json: npm install -D github:flatanimals/pi-harness" >&2
    echo "(@flatanimals/pi-harness on npm is coming soon, not yet published.)" >&2
    echo "To skip as a human only: PI_HARNESS_SKIP_SCAN=1" >&2
    exit 1
  fi
  "\$_pi_harness_bin" scan --staged || exit \$?
fi
${HOOK_END}
`;

/**
 * Whether the pre-commit hook will find a `pi-harness` binary in `cwd`: the
 * project's node_modules/.bin, or PATH. When it will not, every commit fails
 * ("pi-harness not found") until one is installed. Running init through npx
 * installs nothing permanent, and Rails projects have no node_modules.
 */
export function hookCanRunPiHarness(cwd: string, pathEnv: string | undefined = process.env.PATH): boolean {
  if (existsSync(join(cwd, "node_modules", ".bin", "pi-harness"))) return true;
  // npx puts its temporary install (~/.npm/_npx/<hash>/node_modules/.bin) on PATH
  // for the duration of the command; it is gone by the first commit.
  const persistent = (dir: string) => !dir.split(sep).includes("_npx");
  return (pathEnv ?? "")
    .split(delimiter)
    .some((dir) => dir && persistent(dir) && existsSync(join(dir, "pi-harness")));
}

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
      // Upgrade in place if an older insecure snippet is present
      if (hookContainsInsecureNpxFallback(existing)) {
        const upgraded = existing.replace(
          new RegExp(`${HOOK_BEGIN}[\\s\\S]*?${HOOK_END}`),
          HOOK_SNIPPET.trimEnd()
        );
        const tmp = hookPath + ".pi-harness.tmp";
        writeFileSync(tmp, upgraded, { mode: 0o755 });
        renameSync(tmp, hookPath);
        chmodSync(hookPath, 0o755);
        return {
          installed: true,
          path: hookPath,
          chained: false,
          skipped: false,
          message: "Upgraded pre-commit hook (removed insecure npx pi-harness fallback)",
        };
      }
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
