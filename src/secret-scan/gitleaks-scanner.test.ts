import { describe, it, expect, afterEach } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GitleaksScanner, detectGitleaks } from "./gitleaks-scanner.js";

// High-entropy on purpose: gitleaks ignores keys like AKIAZZZZ….
const AWS_KEY = "AKIA" + "Q3HX7VNB2KDM9WLP";

describe.skipIf(!detectGitleaks())("GitleaksScanner with the real gitleaks binary", () => {
  it("finds a secret in written content", async () => {
    const findings = await new GitleaksScanner().scanContent("src/k.ts", `const k = "${AWS_KEY}";`);
    expect(findings).toEqual([expect.objectContaining({ file: "src/k.ts", ruleId: "aws-access-token" })]);
  });

  it("reports nothing for clean content", async () => {
    expect(await new GitleaksScanner().scanContent("src/ok.ts", "export const a = 1;")).toEqual([]);
  });
});

describe("GitleaksScanner when gitleaks cannot run the scan", () => {
  const originalPath = process.env.PATH;
  let shimDir: string | undefined;

  afterEach(() => {
    process.env.PATH = originalPath;
    if (shimDir) rmSync(shimDir, { recursive: true, force: true });
    shimDir = undefined;
  });

  it("throws instead of reporting no findings", async () => {
    shimDir = mkdtempSync(join(tmpdir(), "gitleaks-shim-"));
    const shim = join(shimDir, "gitleaks");
    writeFileSync(shim, "#!/bin/sh\necho 'Error: unknown flag' >&2\nexit 126\n");
    chmodSync(shim, 0o755);
    process.env.PATH = `${shimDir}:${originalPath}`;

    await expect(new GitleaksScanner().scanContent("src/k.ts", AWS_KEY)).rejects.toThrow(/gitleaks failed: Error: unknown flag/);
  });
});
