import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("./gitleaks-scanner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gitleaks-scanner.js")>();
  return { ...actual, detectGitleaks: vi.fn() };
});

const { detectGitleaks } = await import("./gitleaks-scanner.js");
const { createScanner, resetScannerCache } = await import("./scanner.js");
const detect = vi.mocked(detectGitleaks);

describe("createScanner", () => {
  beforeEach(() => {
    resetScannerCache();
    detect.mockReset();
  });

  it("probes for gitleaks only once across many calls", () => {
    detect.mockReturnValue(false);
    for (let i = 0; i < 5; i++) createScanner("auto");
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it("uses gitleaks in auto mode when available", () => {
    detect.mockReturnValue(true);
    expect(createScanner("auto").name).toBe("gitleaks");
  });

  it("falls back to the builtin scanner in auto mode", () => {
    detect.mockReturnValue(false);
    expect(createScanner("auto").name).toBe("builtin");
  });

  it("never probes in builtin mode", () => {
    expect(createScanner("builtin").name).toBe("builtin");
    expect(detect).not.toHaveBeenCalled();
  });

  it("throws in gitleaks mode when gitleaks is missing", () => {
    detect.mockReturnValue(false);
    expect(() => createScanner("gitleaks")).toThrow(/not found/);
  });

  it("re-probes after resetScannerCache()", () => {
    detect.mockReturnValue(false);
    createScanner("auto");
    resetScannerCache();
    detect.mockReturnValue(true);
    expect(createScanner("auto").name).toBe("gitleaks");
    expect(detect).toHaveBeenCalledTimes(2);
  });
});
