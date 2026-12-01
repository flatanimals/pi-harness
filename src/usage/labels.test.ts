import { describe, it, expect } from "vitest";
import {
  boundLabels,
  assertLabelCardinality,
  normalizeToolLabel,
  ALLOWED_LABEL_KEYS,
} from "./labels.js";

describe("metric label bounding", () => {
  it("allows only the closed label set", () => {
    const labels = boundLabels({
      model: "gpt",
      provider: "openai",
      tool: "bash",
      token_type: "input",
      phase: "build",
      outcome: "ok",
      session_id: "should-drop",
      path: "/secret",
      command: "rm -rf",
      repo: "evil",
      user: "alice",
    });

    expect(Object.keys(labels).sort()).toEqual(
      ["model", "outcome", "phase", "provider", "token_type", "tool"].sort()
    );
    expect(labels["session_id"]).toBeUndefined();
    expect(labels["path"]).toBeUndefined();
    assertLabelCardinality(labels);
  });

  it("maps unknown tools to other and mcp_* to mcp", () => {
    expect(normalizeToolLabel("bash")).toBe("bash");
    expect(normalizeToolLabel("mcp__jira__search")).toBe("mcp");
    expect(normalizeToolLabel("custom_thing")).toBe("other");
    expect(normalizeToolLabel("my_tool", ["my_tool"])).toBe("my_tool");
  });

  it("throws on disallowed labels via assert", () => {
    expect(() => assertLabelCardinality({ session: "x" })).toThrow(/Disallowed/);
  });

  it("ALLOWED_LABEL_KEYS is a small closed set", () => {
    expect(ALLOWED_LABEL_KEYS.size).toBeLessThanOrEqual(6);
  });
});
