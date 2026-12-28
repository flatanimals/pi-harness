import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import allowedPathsGuard from "./allowed-paths.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function setup(repo: string) {
  const handlers = new Map<string, Handler>();
  const api = { on: (name: string, h: Handler) => handlers.set(name, h), events: { emit: vi.fn(), on: vi.fn() } };
  allowedPathsGuard(api as unknown as Parameters<typeof allowedPathsGuard>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn() } };
  const call = (toolName: string, input: Record<string, unknown>) =>
    handlers.get("tool_call")!({ toolName, toolCallId: "t1", input }, ctx);
  return { call, ctx };
}

describe("allowed-paths extension", () => {
  let repo: string;
  const original = process.env.PI_HARNESS_ALLOWED_PATHS;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "allowed-paths-ext-")));
    mkdirSync(join(repo, "src", "auth"), { recursive: true });
    writeFileSync(join(repo, "src", "auth", "login.ts"), "x\n");
  });

  afterEach(() => {
    if (original === undefined) delete process.env.PI_HARNESS_ALLOWED_PATHS;
    else process.env.PI_HARNESS_ALLOWED_PATHS = original;
    rmSync(repo, { recursive: true, force: true });
  });

  it("allows writes when no --allow-path scope is stamped", async () => {
    delete process.env.PI_HARNESS_ALLOWED_PATHS;
    const { call } = setup(repo);
    expect(await call("write", { path: "README.md", content: "x" })).toBeUndefined();
  });

  it("allows in-scope write/edit and blocks out-of-scope paths", async () => {
    process.env.PI_HARNESS_ALLOWED_PATHS = JSON.stringify(["src/auth/**", "tests/auth/**"]);
    const { call } = setup(repo);
    expect(await call("write", { path: "src/auth/login.ts", content: "y" })).toBeUndefined();
    expect(await call("edit", { path: "src/auth/login.ts", edits: [] })).toBeUndefined();
    const blocked = await call("write", { path: "README.md", content: "nope" });
    expect(blocked).toEqual(
      expect.objectContaining({
        block: true,
        reason: expect.stringContaining("src/auth/**"),
      })
    );
  });

  it("blocks writes when the launcher stamp is malformed", async () => {
    process.env.PI_HARNESS_ALLOWED_PATHS = "{]";
    const { call } = setup(repo);
    const blocked = await call("write", { path: "src/auth/login.ts", content: "y" });
    expect(blocked).toEqual(expect.objectContaining({ block: true }));
  });
});
