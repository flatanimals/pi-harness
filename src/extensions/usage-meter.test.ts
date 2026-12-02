import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import usageMeter from "./usage-meter.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function setup(repo: string) {
  const handlers = new Map<string, Handler[]>();
  const api = {
    on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
    registerCommand: vi.fn(),
  };
  usageMeter(api as unknown as Parameters<typeof usageMeter>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn() } };
  const emit = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) await h(event, ctx);
  };
  return { emit, ctx };
}

const assistant = (input: number, output: number, cost: number) => ({
  message: { role: "assistant", model: "m", provider: "p", usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: { total: cost } } },
});

describe("usage-meter extension", () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "usage-meter-"));
    clearConfigCache();
  });

  afterEach(() => {
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  it("sums usage across continuations within one task", async () => {
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(100, 10, 0.01));
    await emit("agent_start"); // continuation
    await emit("message_end", assistant(200, 20, 0.02));
    await emit("agent_settled", { aborted: false });

    const summary = String(ctx.ui.notify.mock.calls.at(-1)![0]);
    expect(summary).toContain("input=300");
    expect(summary).toContain("output=30");
  });

  it("starts fresh totals for the next task", async () => {
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(100, 10, 0.01));
    await emit("agent_settled", { aborted: false });

    await emit("agent_start");
    await emit("message_end", assistant(5, 1, 0));
    await emit("agent_settled", { aborted: false });

    const summary = String(ctx.ui.notify.mock.calls.at(-1)![0]);
    expect(summary).toContain("input=5 ");
  });

  it("writes usage JSONL under the session cwd", async () => {
    const { emit } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(1, 1, 0));
    await emit("agent_settled", { aborted: false });

    const dir = join(repo, ".pi", "runs");
    const file = readdirSync(dir).find((f) => f.endsWith(".usage.jsonl"))!;
    const lines = readFileSync(join(dir, file), "utf-8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2); // one turn + summary
  });

  it("records nothing when usage is disabled", async () => {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ usage: { enabled: false } }));
    const { emit, ctx } = setup(repo);
    await emit("agent_start");
    await emit("message_end", assistant(1, 1, 0));
    await emit("agent_settled", { aborted: false });

    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(existsSync(join(repo, ".pi", "runs"))).toBe(false);
  });
});
