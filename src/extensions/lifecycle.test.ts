import { describe, it, expect, afterEach } from "vitest";
import { beginTaskIdentity, endTaskIdentity } from "./lifecycle.js";

describe("beginTaskIdentity", () => {
  const original = process.env.PI_HARNESS_RUN_ID;

  afterEach(() => {
    endTaskIdentity();
    if (original === undefined) delete process.env.PI_HARNESS_RUN_ID;
    else process.env.PI_HARNESS_RUN_ID = original;
  });

  it("reuses PI_HARNESS_RUN_ID when present", () => {
    process.env.PI_HARNESS_RUN_ID = "20261226-120000-abcd";
    const identity = beginTaskIdentity("session-1");
    expect(identity.runId).toBe("20261226-120000-abcd");
    expect(identity.sessionId).toBe("session-1");
  });

  it("allocates a new id when PI_HARNESS_RUN_ID is absent", () => {
    delete process.env.PI_HARNESS_RUN_ID;
    const identity = beginTaskIdentity();
    expect(identity.runId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
  });
});
