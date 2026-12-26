import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runPiSession } from "./pi-runner.js";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("runPiSession wall-clock kill", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("kills the process group, including a SIGTERM-trapping grandchild, before resolving 124", async () => {
    dir = mkdtempSync(join(tmpdir(), "pi-runner-kill-"));
    const script = join(dir, "hang.sh");
    const childPidFile = join(dir, "child.pid");
    const grandchildPidFile = join(dir, "grandchild.pid");
    writeFileSync(
      script,
      `#!/bin/sh
trap '' TERM
sleep 60 &
echo $! > "${grandchildPidFile}"
echo $$ > "${childPidFile}"
wait
`,
      { mode: 0o755 }
    );

    const started = Date.now();
    const result = await runPiSession({
      cwd: dir,
      prompt: "unused",
      timeoutMs: 300,
      killGraceMs: 400,
      command: "sh",
      commandArgs: [script],
    });
    const elapsed = Date.now() - started;

    expect(result.code).toBe(124);
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(existsSync(childPidFile)).toBe(true);
    expect(existsSync(grandchildPidFile)).toBe(true);

    const childPid = Number(readFileSync(childPidFile, "utf-8").trim());
    const grandchildPid = Number(readFileSync(grandchildPidFile, "utf-8").trim());
    expect(childPid).toBeGreaterThan(0);
    expect(grandchildPid).toBeGreaterThan(0);
    expect(pidAlive(childPid)).toBe(false);
    expect(pidAlive(grandchildPid)).toBe(false);

    const leftover = spawnSync("ps", ["-p", String(grandchildPid)], { encoding: "utf-8" });
    expect(leftover.status).not.toBe(0);
  });
});
