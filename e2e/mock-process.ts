/**
 * Start/stop the e2e mock server without leaking processes.
 *
 * The server runs as `npx tsx mock-server.ts`, so killing the spawned `npx`
 * process alone leaves the real server running as an orphan that keeps the
 * port. A later run would then talk to the stale server (its own server
 * fails with EADDRINUSE) until the orphan dies mid-run. Running the server
 * in its own process group and signalling the whole group avoids that.
 *
 * The runners call process.exit() inside try { } finally { stop() }, which
 * skips the finally block, so the server is also stopped from an "exit" hook.
 */

import { spawn, type ChildProcess } from "node:child_process";

export function spawnMockServer(script: string, port: number, debugPrefix = "[mock]"): ChildProcess {
  const proc = spawn("npx", ["tsx", script], {
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // own process group, so stopMockProcess can kill npx and its children
  });
  proc.stdout?.on("data", (data) => {
    if (process.env["DEBUG"]) console.log(`${debugPrefix} ${data}`);
  });
  proc.stderr?.on("data", (data) => {
    if (process.env["DEBUG"]) console.error(`${debugPrefix} ${data}`);
  });
  // process.kill is synchronous, so this works even on process.exit()
  process.once("exit", () => stopMockProcess(proc));
  return proc;
}

/** Kill the mock server's whole process group. Safe to call more than once. */
export function stopMockProcess(proc: ChildProcess | null): void {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    proc.kill("SIGTERM");
  }
}

/** Fail fast if something (e.g. a stale mock server) already answers on the port. */
export async function assertPortFree(url: string): Promise<void> {
  try {
    await fetch(`${url}/health`);
  } catch {
    return; // nothing listening: good
  }
  throw new Error(`${url} is already in use (stale mock server?). Stop it and re-run.`);
}
