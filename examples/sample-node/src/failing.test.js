import { describe, it } from "node:test";
import assert from "node:assert";

/**
 * This test file contains a deliberately failing test.
 * Rename to .test.js.disabled to disable it.
 * Used to verify that checks-gate catches failures.
 */
describe("failing tests", () => {
  it("this test passes", () => {
    assert.strictEqual(1 + 1, 2);
  });

  // Uncomment to have a failing test:
  // it("this test fails", () => {
  //   assert.strictEqual(1 + 1, 3, "Intentional failure");
  // });
});
