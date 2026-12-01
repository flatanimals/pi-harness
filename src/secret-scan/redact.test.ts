import { describe, it, expect } from "vitest";
import { redactSecrets, REDACTED } from "./redact.js";

describe("redactSecrets", () => {
  it("redacts AWS-shaped keys", () => {
    const key = "AKIA" + "Z".repeat(16);
    const out = redactSecrets(`key=${key}`);
    expect(out).not.toContain(key);
    expect(out).toContain(REDACTED);
  });

  it("redacts assignment-style secrets", () => {
    const value = "supersecretvalue123456";
    const out = redactSecrets(`API_SECRET=${value}`);
    expect(out).not.toContain(value);
    expect(out).toContain("API_SECRET");
  });

  it("redacts private key blocks", () => {
    const block = "-----BEGIN PRIVATE KEY-----\nABCDEF\n-----END PRIVATE KEY-----";
    const out = redactSecrets(block);
    expect(out).not.toContain("ABCDEF");
    expect(out).toContain(REDACTED);
  });
});
