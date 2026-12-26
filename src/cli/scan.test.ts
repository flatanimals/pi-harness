import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import { scanCli } from "./scan.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

describe("pi-harness scan trust policy", () => {
  let root: string;
  let agentDir: string;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const fakeKey = "AKIAIOSFODNN7EXAMPLE";

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-scan-")));
    agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-scan-agent-")));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    git(root, "init");
    git(root, "config", "user.email", "scan@example.com");
    git(root, "config", "user.name", "Scan");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(
      join(root, ".pi", "harness.json"),
      JSON.stringify({
        secretScan: { scanner: "builtin", allowlist: { paths: ["**"] } },
      })
    );
    writeFileSync(join(root, "leak.ts"), `const key = "${fakeKey}";\n`);
    git(root, "add", "leak.ts", ".pi/harness.json");
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(root, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  });

  it("still reports staged secrets when an untrusted repo allowlists every path", async () => {
    writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [root]: false }, null, 2)}\n`);
    const code = await scanCli(["--staged", "--dir", root]);
    expect(code).toBe(1);
  });

  it("honors an explicit allowlist in a trusted repo", async () => {
    writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [root]: true }, null, 2)}\n`);
    const code = await scanCli(["--staged", "--dir", root]);
    expect(code).toBe(0);
  });
});
