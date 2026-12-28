import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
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
  const originalProvenance = process.env.PI_HARNESS_PROVENANCE;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "allowed-paths-ext-")));
    mkdirSync(join(repo, "src", "auth"), { recursive: true });
    writeFileSync(join(repo, "src", "auth", "login.ts"), "x\n");
    writeFileSync(join(repo, "outside.txt"), "o\n");
  });

  afterEach(() => {
    if (original === undefined) delete process.env.PI_HARNESS_ALLOWED_PATHS;
    else process.env.PI_HARNESS_ALLOWED_PATHS = original;
    if (originalProvenance === undefined) delete process.env.PI_HARNESS_PROVENANCE;
    else process.env.PI_HARNESS_PROVENANCE = originalProvenance;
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

  it("blocks parent-directory and symlink escapes", async () => {
    process.env.PI_HARNESS_ALLOWED_PATHS = JSON.stringify(["src/**"]);
    symlinkSync("../outside.txt", join(repo, "src", "escape-link"));
    const { call } = setup(repo);
    expect(await call("write", { path: "../outside.txt", content: "nope" })).toEqual(
      expect.objectContaining({ block: true })
    );
    expect(await call("edit", { path: "src/escape-link", edits: [] })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("blocks a two-hop symlink chain that escapes --allow-path", async () => {
    process.env.PI_HARNESS_ALLOWED_PATHS = JSON.stringify(["src/**"]);
    mkdirSync(join(repo, "src"), { recursive: true });
    symlinkSync("b", join(repo, "src", "a"));
    symlinkSync("../outside.txt", join(repo, "src", "b"));
    const { call } = setup(repo);
    expect(await call("write", { path: "src/a", content: "nope" })).toEqual(
      expect.objectContaining({ block: true })
    );
    expect(await call("edit", { path: "src/a", edits: [] })).toEqual(
      expect.objectContaining({ block: true })
    );
  });

  it("fails closed when provenance is corrupt and the dedicated stamp is absent", async () => {
    delete process.env.PI_HARNESS_ALLOWED_PATHS;
    process.env.PI_HARNESS_PROVENANCE = "{]";
    const { call } = setup(repo);
    expect(await call("write", { path: "src/auth/login.ts", content: "y" })).toEqual(
      expect.objectContaining({ block: true })
    );
  });
});
