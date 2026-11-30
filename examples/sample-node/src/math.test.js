import { describe, it } from "node:test";
import assert from "node:assert";
import { add, subtract, multiply, divide } from "./math.js";

describe("math utilities", () => {
  describe("add", () => {
    it("adds two positive numbers", () => {
      assert.strictEqual(add(2, 3), 5);
    });

    it("adds negative numbers", () => {
      assert.strictEqual(add(-1, -2), -3);
    });
  });

  describe("subtract", () => {
    it("subtracts two numbers", () => {
      assert.strictEqual(subtract(5, 3), 2);
    });
  });

  describe("multiply", () => {
    it("multiplies two numbers", () => {
      assert.strictEqual(multiply(3, 4), 12);
    });
  });

  describe("divide", () => {
    it("divides two numbers", () => {
      assert.strictEqual(divide(10, 2), 5);
    });

    it("throws on division by zero", () => {
      assert.throws(() => divide(10, 0), /Division by zero/);
    });
  });
});
