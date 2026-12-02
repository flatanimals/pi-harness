import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearConfigCache } from "../config/loader.js";
import protectedPaths from "./protected-paths.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function setup(repo: string) {
  const handlers = new Map<string, Handler>();
  const api = { on: (name: string, h: Handler) => handlers.set(name, h), events: { emit: vi.fn(), on: vi.fn() } };
  protectedPaths(api as unknown as Parameters<typeof protectedPaths>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn() } };
  const call = (toolName: string, input: Record<string, unknown>) => handlers.get("tool_call")!({ toolName, input }, ctx);
  return { call, ctx, events: api.events };
}

describe("protected-paths extension", () => {
  let repo: string;
  let originalCwd: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "protected-paths-")));
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ protectedPaths: ["*.lock", "db/schema.rb"] }));
    originalCwd = process.cwd();
    process.chdir(repo);
    clearConfigCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
  });

  describe("write/edit", () => {
    it.each([
      [".env", ".env"],
      [".git/hooks/pre-commit", ".git/"],
      ["packages/a/yarn.lock", "*.lock"],
      ["db/schema.rb", "db/schema.rb"],
    ])("blocks %s (relative)", async (path, pattern) => {
      const { call, ctx } = setup(repo);
      const result = await call("write", { path, content: "x" });
      expect(result).toEqual(expect.objectContaining({ block: true, reason: expect.stringContaining(pattern) }));
      expect(ctx.ui.notify).toHaveBeenCalled();
    });

    it("blocks absolute paths inside the repo", async () => {
      const { call } = setup(repo);
      const result = await call("edit", { path: join(repo, ".git", "hooks", "pre-commit"), edits: [] });
      expect(result).toEqual(expect.objectContaining({ block: true }));
    });

    it.each(["src/index.ts", ".env.example", ".gitignore", "docs/schema.rb"])("allows %s", async (path) => {
      const { call } = setup(repo);
      expect(await call("write", { path, content: "x" })).toBeUndefined();
    });

    it("reports blocks on pi.events", async () => {
      const { call, events } = setup(repo);
      await call("write", { path: ".env", content: "x" });
      expect(events.emit).toHaveBeenCalledWith(
        "pi-harness:block",
        expect.objectContaining({ source: "protected-paths", tool: "write", target: ".env" })
      );
    });

    it("emits nothing for allowed writes", async () => {
      const { call, events } = setup(repo);
      await call("write", { path: "src/a.ts", content: "x" });
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("ignores other tools", async () => {
      const { call } = setup(repo);
      expect(await call("read", { path: ".env" })).toBeUndefined();
    });
  });

  describe("bash", () => {
    it.each([
      "rm -rf .git",
      "echo SECRET=1 >> .env",
      "ls && rm yarn.lock",
      "cd .git && rm config",
      `rm -rf ${"REPO"}/.git/hooks`,
    ])("blocks %j", async (template) => {
      const { call } = setup(repo);
      const command = template.replace("REPO", repo);
      expect(await call("bash", { command })).toEqual(expect.objectContaining({ block: true }));
    });

    it.each([
      "cat .env",
      "git add .gitignore",
      "ls node_modules 2>&1 | head -2",
      "rm src/old.ts",
      "git commit -m 'update .github workflow'",
    ])("allows %j", async (command) => {
      const { call } = setup(repo);
      expect(await call("bash", { command })).toBeUndefined();
    });
  });
});
