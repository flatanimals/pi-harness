import { describe, it, expect } from "vitest";
import { parsePorcelainZ } from "./git-status.js";

describe("parsePorcelainZ", () => {
  it("returns paths for modified, added, deleted and untracked files", () => {
    expect(parsePorcelainZ(" M src/a.ts\0A  src/b.ts\0 D old.ts\0?? new.txt\0")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "old.ts",
      "new.txt",
    ]);
  });

  it("reports the new path of a rename and skips the original", () => {
    expect(parsePorcelainZ("R  new name.ts\0old name.ts\0 M other.ts\0")).toEqual(["new name.ts", "other.ts"]);
  });

  it("handles copies like renames", () => {
    expect(parsePorcelainZ("C  copy.ts\0orig.ts\0")).toEqual(["copy.ts"]);
  });

  it("keeps spaces and special characters unquoted", () => {
    expect(parsePorcelainZ('?? dir/with space/"q".txt\0')).toEqual(['dir/with space/"q".txt']);
  });

  it("returns an empty list for empty output", () => {
    expect(parsePorcelainZ("")).toEqual([]);
  });
});
