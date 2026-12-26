import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "./loader.js";
import { isCliProjectTrusted, loadCliConfig } from "./cli-trust.js";

describe("CLI project trust", () => {
  let root: string;
  let agentDir: string;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cli-trust-")));
    agentDir = realpathSync(mkdtempSync(join(tmpdir(), "cli-trust-agent-")));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "harness.json"), JSON.stringify({ approval: { mode: "contained" } }));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(root, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  });

  it("does not auto-trust a project that only contains harness.json", () => {
    expect(isCliProjectTrusted(root)).toBe(false);
    expect(loadCliConfig(root).config.approval.mode).toBe("required");
    expect(loadCliConfig(root).trusted).toBe(false);
  });

  it("does not auto-trust a subdirectory of a repo whose root has harness.json", () => {
    const nested = join(root, "src", "pkg");
    mkdirSync(nested, { recursive: true });
    expect(isCliProjectTrusted(nested)).toBe(false);
  });

  it("honors a saved trust decision for a harness.json project", () => {
    writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [root]: true }, null, 2)}\n`);
    expect(isCliProjectTrusted(root)).toBe(true);
    expect(loadCliConfig(root).config.approval.mode).toBe("contained");
  });

  it("restricts untrusted config when trust.json records false", () => {
    writeFileSync(join(agentDir, "trust.json"), `${JSON.stringify({ [root]: false }, null, 2)}\n`);
    expect(isCliProjectTrusted(root)).toBe(false);
    const loaded = loadCliConfig(root);
    expect(loaded.trusted).toBe(false);
    expect(loaded.config.approval.mode).toBe("required");
    expect(loaded.ignored).toContain("approval.mode");
  });
});
