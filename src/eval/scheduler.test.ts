import { describe, it, expect } from "vitest";
import { expandBenchmarkMatrix, runBounded } from "./scheduler.js";

describe("expandBenchmarkMatrix", () => {
  it("expands cases × models × trials in stable order", () => {
    const work = expandBenchmarkMatrix({
      cases: [{ id: "a" }, { id: "b" }],
      models: ["m1", "m2"],
      trials: 2,
    });
    expect(work.map((w) => `${w.case.id}:${w.model}:${w.trial}`)).toEqual([
      "a:m1:1",
      "a:m1:2",
      "a:m2:1",
      "a:m2:2",
      "b:m1:1",
      "b:m1:2",
      "b:m2:1",
      "b:m2:2",
    ]);
  });

  it("uses a single undefined model slot when models is empty", () => {
    const work = expandBenchmarkMatrix({
      cases: [{ id: "only" }],
      models: [],
      trials: 1,
    });
    expect(work).toHaveLength(1);
    expect(work[0]?.model).toBeUndefined();
    expect(work[0]?.trial).toBe(1);
  });
});

describe("runBounded", () => {
  it("preserves order and respects concurrency bound", async () => {
    const active: number[] = [];
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5, 6];

    const results = await runBounded(items, 2, async (n) => {
      active.push(n);
      maxActive = Math.max(maxActive, active.length);
      await new Promise((r) => setTimeout(r, 15));
      active.splice(active.indexOf(n), 1);
      return n * 10;
    });

    expect(results).toEqual([10, 20, 30, 40, 50, 60]);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBeGreaterThan(1);
  });

  it("returns empty array for empty input", async () => {
    expect(await runBounded([], 4, async (x) => x)).toEqual([]);
  });

  it("continues other workers when one rejects if caller catches", async () => {
    const seen: number[] = [];
    await expect(
      runBounded([1, 2, 3], 2, async (n) => {
        seen.push(n);
        if (n === 2) throw new Error("boom");
        return n;
      })
    ).rejects.toThrow(/boom/);
    // At least the failing item was attempted; siblings may have completed.
    expect(seen).toContain(2);
  });
});
