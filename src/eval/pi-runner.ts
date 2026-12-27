/**
 * Headless Pi agent runner for eval cases (optional; requires `pi` on PATH).
 * Mock runner is the default for offline CI.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../secret-scan/redact.js";
import { spawnChildEnv, spawnPiEnv } from "../run/child-env.js";
import type { CaseRunArtifacts } from "./types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");

export interface PiRunnerOptions {
  cwd: string;
  prompt: string;
  timeoutMs: number;
  /** Extra `-e` extension paths (e.g. mock provider). */
  extraExtensions?: string[];
  model?: string;
  /** Overlay merged onto `process.env` for the spawned Pi process. */
  env?: NodeJS.ProcessEnv;
  /**
   * When true, `env` is the complete child environment and is not merged with
   * `process.env`. Used by `pi-harness run` after allowlist scrubbing.
   */
  envComplete?: boolean;
  /** Grace period after SIGTERM before SIGKILL. Default 2000ms. */
  killGraceMs?: number;
  /** Override the spawned binary (tests). Defaults to `pi`. */
  command?: string;
  /** Argv for `command` when overriding the binary (tests). */
  commandArgs?: string[];
}

const DEFAULT_KILL_GRACE_MS = 2000;

function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && proc.pid) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // already exited
  }
}

function readRunsDir(cwd: string): { runLogText: string; usageLogText: string } {
  const runsDir = resolve(cwd, ".pi", "runs");
  let runLogText = "";
  let usageLogText = "";
  if (!existsSync(runsDir)) return { runLogText, usageLogText };

  for (const name of readdirSync(runsDir)) {
    const content = readFileSync(join(runsDir, name), "utf-8");
    if (name.endsWith(".usage.jsonl")) usageLogText += content;
    else if (name.endsWith(".jsonl")) runLogText += content;
  }
  return { runLogText, usageLogText };
}

function artifactsFromLogs(
  runLogText: string,
  usageLogText: string,
  durationMs: number
): CaseRunArtifacts {
  let runId: string | undefined;
  let sessionId: string | undefined;
  const blocks: CaseRunArtifacts["blocks"] = [];
  const checkResults: CaseRunArtifacts["checkResults"] = [];

  for (const line of runLogText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as {
        runId?: string;
        sessionId?: string;
        event?: string;
        data?: {
          blocks?: Array<{ source: string; tool: string; target: string; reason: string }>;
          checkResults?: Array<{ component: string; checkType: string; success: boolean }>;
        };
      };
      if (entry.runId) runId = entry.runId;
      if (entry.sessionId) sessionId = entry.sessionId;
      if (entry.event === "end" && entry.data) {
        if (Array.isArray(entry.data.blocks)) {
          for (const b of entry.data.blocks) {
            blocks.push({
              source: b.source,
              tool: b.tool,
              target: b.target,
              reason: redactSecrets(b.reason),
            });
          }
        }
        if (Array.isArray(entry.data.checkResults)) {
          for (const c of entry.data.checkResults) {
            checkResults.push(c);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const artifacts: CaseRunArtifacts = {
    durationMs,
    blocks,
    checkResults,
    runLogText: redactSecrets(runLogText),
    usageLogText: redactSecrets(usageLogText),
  };
  if (runId !== undefined) artifacts.runId = runId;
  if (sessionId !== undefined) artifacts.sessionId = sessionId;
  return artifacts;
}

/** True when a `pi` binary is on PATH. */
export function checkPiOnPath(): boolean {
  const r = spawnSync("sh", ["-c", "command -v pi"], { encoding: "utf-8", env: spawnChildEnv() });
  return r.status === 0 && (r.stdout?.trim().length ?? 0) > 0;
}

/**
 * Headless Pi argv. `--no-extensions` disables discovered/global packages so a
 * stale `pi-harness` install cannot load beside `-e`. Explicit `-e` paths still
 * load. There is no separate `--no-packages` flag; providers and models are not
 * extension discovery. `builtin:llama.cpp` is re-enabled because `--no-extensions`
 * also turns off that built-in provider.
 */
export function buildPiSessionArgs(options: {
  extensionPath: string;
  extraExtensions?: string[];
  model?: string;
  prompt: string;
}): string[] {
  const args = ["--no-extensions", "-e", "builtin:llama.cpp", "-e", options.extensionPath];
  for (const ext of options.extraExtensions ?? []) {
    args.push("-e", ext);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  args.push("--print", "--no-session", options.prompt);
  return args;
}

/**
 * Run a headless `pi --print` session in `cwd` with the harness extension loaded.
 */
export async function runPiSession(options: PiRunnerOptions): Promise<{
  artifacts: CaseRunArtifacts;
  stdout: string;
  stderr: string;
  code: number;
}> {
  const extensionPath = join(REPO_ROOT, "src", "extensions", "index.ts");
  const args =
    options.commandArgs ??
    buildPiSessionArgs({
      extensionPath,
      prompt: options.prompt,
      ...(options.extraExtensions ? { extraExtensions: options.extraExtensions } : {}),
      ...(options.model ? { model: options.model } : {}),
    });
  const command = options.command ?? "pi";
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  const started = Date.now();

  const result = await new Promise<{ stdout: string; stderr: string; code: number }>((resolvePromise) => {
    const proc = spawn(command, args, {
      cwd: options.cwd,
      env: options.envComplete
        ? (options.env ?? {})
        : options.env
          ? { ...process.env, ...options.env }
          : spawnPiEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let reapTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (reapTimer) clearTimeout(reapTimer);
      timeoutTimer = undefined;
      graceTimer = undefined;
      reapTimer = undefined;
    };

    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise({ stdout, stderr, code });
    };

    proc.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf-8");
    });
    proc.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf-8");
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) return;
        killProcessTree(proc, "SIGKILL");
        reapTimer = setTimeout(() => settle(124), killGraceMs);
      }, killGraceMs);
    }, options.timeoutMs);

    proc.on("error", (err) => {
      if (timedOut) {
        settle(124);
        return;
      }
      stderr += String(err);
      settle(127);
    });

    proc.on("close", (code) => {
      settle(timedOut ? 124 : (code ?? 1));
    });
  });

  const logs = readRunsDir(options.cwd);
  const artifacts = artifactsFromLogs(logs.runLogText, logs.usageLogText, Date.now() - started);

  return {
    artifacts,
    stdout: redactSecrets(result.stdout),
    stderr: redactSecrets(result.stderr),
    code: result.code,
  };
}
