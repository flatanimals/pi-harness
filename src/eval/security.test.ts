import { describe, it, expect } from "vitest";
import { applySecureHarnessOverrides } from "./security.js";

describe("applySecureHarnessOverrides", () => {
  it("allows approval.mode off for headless runs", () => {
    const out = applySecureHarnessOverrides(
      {},
      { approval: { mode: "off" }, checks: { runOn: "off" } }
    );
    expect(out.approval?.mode).toBe("off");
    expect(out.checks?.runOn).toBe("off");
  });

  it("forces secret-scan enabled even when override disables it", () => {
    const out = applySecureHarnessOverrides(
      {},
      {
        secretScan: {
          enabled: false,
          blockOn: ["commit"],
          allowlist: { paths: ["**/*"] },
        },
      }
    );
    expect(out.secretScan?.enabled).toBe(true);
    expect(out.secretScan?.blockOn).toEqual(["commit", "push", "write"]);
    expect(out.secretScan?.allowlist).toEqual({ paths: [], rules: [], fingerprints: [] });
  });

  it("keeps default protected paths even when override clears the list", () => {
    const out = applySecureHarnessOverrides({}, { protectedPaths: [] });
    expect(out.protectedPaths).toEqual(
      expect.arrayContaining([".env", ".git/", "node_modules/", ".pi/harness.json", "harness.json"])
    );
  });

  it("merges extra protected paths on top of defaults", () => {
    const out = applySecureHarnessOverrides({}, { protectedPaths: ["*.lock"] });
    expect(out.protectedPaths).toEqual(expect.arrayContaining([".env", "*.lock"]));
  });

  it("keeps run-log and usage JSONL enabled for graders", () => {
    const out = applySecureHarnessOverrides(
      {},
      { runLog: { enabled: false }, usage: { enabled: false, summary: false } }
    );
    expect(out.runLog?.enabled).toBe(true);
    expect(out.usage?.enabled).toBe(true);
    expect(out.usage?.jsonl).toBe(true);
    expect(out.usage?.summary).toBe(true);
  });

  it("forces ref-guard on even when a fixture disables it", () => {
    const out = applySecureHarnessOverrides(
      {},
      {
        refGuard: { enabled: false },
        containment: { blockMerge: false, blockPublish: false, protectedRefs: [] },
      }
    );
    expect(out.refGuard?.enabled).toBe(true);
    expect(out.containment?.blockMerge).toBe(true);
    expect(out.containment?.blockPublish).toBe(true);
    expect(out.containment?.protectedRefs).toEqual(
      expect.arrayContaining(["main", "master", "release/*"])
    );
  });

  it("forces handoff checks on and branch push off", () => {
    const out = applySecureHarnessOverrides(
      {},
      { handoff: { requireChecks: false, pushBranch: true, requireEval: true, evalTags: ["smoke"] } }
    );
    expect(out.handoff?.requireChecks).toBe(true);
    expect(out.handoff?.pushBranch).toBe(false);
    expect(out.handoff?.requireEval).toBe(true);
    expect(out.handoff?.evalTags).toEqual(["smoke"]);
  });
});
