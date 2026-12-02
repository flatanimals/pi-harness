import { describe, it, expect } from "vitest";
import {
  attributeTools,
  splitOutputAcrossTools,
  estimateTokensFromText,
  hashArgs,
  usageFromMessage,
  markBlocked,
} from "./attribution.js";

describe("usage attribution", () => {
  it("splits output tokens across parallel tool calls", () => {
    expect(splitOutputAcrossTools(10, 3)).toEqual([4, 3, 3]);
    expect(splitOutputAcrossTools(5, 2)).toEqual([3, 2]);
    expect(splitOutputAcrossTools(0, 2)).toEqual([0, 0]);
  });

  it("estimates tokens as ceil(chars/4)", () => {
    expect(estimateTokensFromText("abcd")).toBe(1);
    expect(estimateTokensFromText("abcde")).toBe(2);
  });

  it("attributes exact result input when available", () => {
    const tools = attributeTools({
      usage: { input: 100, output: 30, cacheRead: 0, cacheWrite: 0, total: 130, cost: 0.01 },
      pending: [
        { toolCallId: "1", toolName: "bash", args: { command: "ls" }, phase: "build" },
        { toolCallId: "2", toolName: "read", args: { path: "a.ts" }, phase: "build" },
      ],
      results: [
        { toolCallId: "1", toolName: "bash", exactInputTokens: 12, resultText: "ignored" },
        { toolCallId: "2", toolName: "read", resultText: "abcd" },
      ],
      turnCostUsd: 0.01,
    });

    expect(tools).toHaveLength(2);
    expect(tools[0]!.outputTokens + tools[1]!.outputTokens).toBe(30);
    expect(tools[0]!.resultInputTokens).toBe(12);
    expect(tools[0]!.resultInputKind).toBe("exact");
    expect(tools[1]!.resultInputKind).toBe("estimated");
    expect(tools[1]!.resultInputTokens).toBe(1);
  });

  it("hashes args without retaining secrets", () => {
    const secret = "sk-" + "z".repeat(40);
    const h = hashArgs({ key: secret });
    expect(h).toMatch(/^[a-f0-9]{16}$/);
  });

  it("extracts usage from assistant messages", () => {
    const snap = usageFromMessage({
      role: "assistant",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 1,
        cacheWrite: 2,
        totalTokens: 18,
        cost: { total: 0.001 },
      },
    });
    expect(snap).toEqual({
      input: 10,
      output: 5,
      cacheRead: 1,
      cacheWrite: 2,
      total: 18,
      cost: 0.001,
    });
  });
});

describe("markBlocked", () => {
  const pending = [
    { toolCallId: "a", toolName: "write", args: {}, phase: "none" as const },
    { toolCallId: "b", toolName: "bash", args: {}, phase: "none" as const },
  ];

  it("marks existing results of blocked calls", () => {
    const results = [{ toolCallId: "a", toolName: "write", isError: true }];
    expect(markBlocked(pending, results, new Set(["a"]))).toEqual([{ toolCallId: "a", toolName: "write", isError: true, blocked: true }]);
  });

  it("adds a result for blocked calls that produced none", () => {
    expect(markBlocked(pending, [], new Set(["b"]))).toEqual([{ toolCallId: "b", toolName: "bash", blocked: true }]);
  });

  it("leaves other calls alone and does not mutate its input", () => {
    const results = [{ toolCallId: "a", toolName: "write" }];
    const out = markBlocked(pending, results, new Set(["zzz"]));
    expect(out).toEqual(results);
    expect(results[0]).not.toHaveProperty("blocked");
  });

  it("makes attributeTools report outcome 'blocked' (over 'error')", () => {
    const results = markBlocked(pending, [{ toolCallId: "a", toolName: "write", isError: true }], new Set(["a"]));
    const tools = attributeTools({ usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0, total: 10, cost: 0 }, pending, results, turnCostUsd: 0 });
    expect(tools.map((t) => t.outcome)).toEqual(["blocked", "ok"]);
  });
});
