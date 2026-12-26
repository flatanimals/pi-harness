import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { clearConfigCache } from "../config/loader.js";
import secretScan from "./secret-scan.js";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

// Built at runtime so this file never contains a literal secret
const AWS_KEY = "AKIA" + "Q".repeat(16);

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function setup(repo: string) {
  const handlers = new Map<string, Handler>();
  const events = { emit: vi.fn(), on: vi.fn() };
  const api = { on: (n: string, h: Handler) => handlers.set(n, h), events };
  secretScan(api as unknown as Parameters<typeof secretScan>[0]);
  const ctx = { cwd: repo, isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn() } };
  const call = (toolName: string, input: Record<string, unknown>) =>
    handlers.get("tool_call")!({ toolName, input }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>;
  return { call, events, ctx };
}

describe("secret-scan extension", () => {
  let repo: string;
  let elsewhere: string;
  let originalCwd: string;

  const config = (secretScan: object) => {
    writeFileSync(join(repo, ".pi", "harness.json"), JSON.stringify({ secretScan: { scanner: "builtin", ...secretScan } }));
    clearConfigCache();
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "secret-scan-"));
    elsewhere = mkdtempSync(join(tmpdir(), "secret-scan-other-"));
    mkdirSync(join(repo, ".pi"), { recursive: true });
    config({});
    // Prove the extension uses ctx.cwd, not process.cwd()
    originalCwd = process.cwd();
    process.chdir(elsewhere);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearConfigCache();
    rmSync(repo, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  });

  describe("write/edit", () => {
    it("blocks a write containing a secret, without echoing it", async () => {
      const { call } = setup(repo);
      const result = await call("write", { path: "src/config.ts", content: `export const key = "${AWS_KEY}";` });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain("aws-access-key");
      expect(result?.reason).not.toContain(AWS_KEY);
    });

    it("blocks an edit whose new text contains a secret", async () => {
      const { call } = setup(repo);
      const result = await call("edit", { path: "src/a.ts", edits: [{ oldText: "a", newText: `k = "${AWS_KEY}"` }] });
      expect(result?.block).toBe(true);
    });

    it("allows clean writes", async () => {
      const { call } = setup(repo);
      expect(await call("write", { path: "src/a.ts", content: "export const x = 1;" })).toBeUndefined();
    });

    it("allows secrets in allowlisted paths", async () => {
      config({ allowlist: { paths: ["fixtures/**"] } });
      const { call } = setup(repo);
      expect(await call("write", { path: "fixtures/key.txt", content: AWS_KEY })).toBeUndefined();
    });

    it("does not scan writes when blockOn excludes write", async () => {
      config({ blockOn: ["commit"] });
      const { call } = setup(repo);
      expect(await call("write", { path: "src/a.ts", content: AWS_KEY })).toBeUndefined();
    });

    it("does nothing when disabled", async () => {
      config({ enabled: false });
      const { call } = setup(repo);
      expect(await call("write", { path: "src/a.ts", content: AWS_KEY })).toBeUndefined();
    });

    it("reports blocks on pi.events with the path as target", async () => {
      const { call, events } = setup(repo);
      await call("write", { path: "src/config.ts", content: AWS_KEY });
      expect(events.emit).toHaveBeenCalledWith(
        "pi-harness:block",
        expect.objectContaining({ source: "secret-scan", tool: "write", target: "src/config.ts" })
      );
    });
  });

  describe("bash", () => {
    it("blocks a command containing a secret and redacts it in the block event", async () => {
      const { call, events } = setup(repo);
      const result = await call("bash", { command: `echo "AWS_KEY=${AWS_KEY}" > creds.txt` });
      expect(result?.block).toBe(true);
      const payload = events.emit.mock.calls[0]![1] as { target: string };
      expect(payload.target).not.toContain(AWS_KEY);
    });

    it.each([
      "git commit --no-verify -m x",
      "git commit -n -m x",
      "git -c core.hooksPath=/dev/null commit -m x",
      "HUSKY=0 git push",
      "PI_HARNESS_SKIP_SCAN=1 git commit -m x",
    ])("blocks hook bypass %j", async (command) => {
      const { call } = setup(repo);
      expect((await call("bash", { command }))?.block).toBe(true);
    });

    it.each(["ls -la", "git status", "git log --oneline -5"])("allows %j", async (command) => {
      const { call } = setup(repo);
      expect(await call("bash", { command })).toBeUndefined();
    });

    describe("git commit scans the staged diff in ctx.cwd", () => {
      beforeEach(() => {
        git(repo, "init", "-q");
        git(repo, "config", "user.email", "t@example.com");
        git(repo, "config", "user.name", "t");
      });

      it("blocks a commit with a staged secret", async () => {
        writeFileSync(join(repo, "creds.ts"), `const k = "${AWS_KEY}";\n`);
        git(repo, "add", "creds.ts");
        const { call } = setup(repo);

        const result = await call("bash", { command: "git commit -m 'add creds'" });

        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("creds.ts");
        expect(result?.reason).not.toContain(AWS_KEY);
      });

      it("allows a commit with a clean staged diff", async () => {
        writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
        git(repo, "add", "a.ts");
        const { call } = setup(repo);

        expect(await call("bash", { command: "git commit -m 'add a'" })).toBeUndefined();
      });
    });

    describe("git commit scans the repository the invocation targets", () => {
      let repoB: string;

      const initRepo = (dir: string) => {
        git(dir, "init", "-q");
        git(dir, "config", "user.email", "t@example.com");
        git(dir, "config", "user.name", "t");
        writeFileSync(join(dir, "README.md"), "clean\n");
        git(dir, "add", "README.md");
        git(dir, "commit", "-m", "init");
      };

      beforeEach(() => {
        initRepo(repo);
        repoB = realpathSync(mkdtempSync(join(tmpdir(), "secret-scan-b-")));
        initRepo(repoB);
      });

      afterEach(() => {
        rmSync(repoB, { recursive: true, force: true });
      });

      it("blocks git -C repoB commit when repoB has a staged secret and cwd is clean", async () => {
        writeFileSync(join(repoB, "creds.ts"), `const k = "${AWS_KEY}";\n`);
        git(repoB, "add", "creds.ts");
        const { call } = setup(repo);

        const result = await call("bash", { command: `git -C ${repoB} commit -m "x"` });
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("creds.ts");
        expect(result?.reason).not.toContain(AWS_KEY);
      });

      it("blocks git --git-dir/--work-tree commit when the target repo has a staged secret", async () => {
        writeFileSync(join(repoB, "creds.ts"), `const k = "${AWS_KEY}";\n`);
        git(repoB, "add", "creds.ts");
        const { call } = setup(repo);

        const result = await call("bash", {
          command: `git --git-dir=${repoB}/.git --work-tree=${repoB} commit -m "x"`,
        });
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain("creds.ts");
      });

      it("allows a clean git -C repoB commit while cwd stays clean", async () => {
        writeFileSync(join(repoB, "a.ts"), "export const a = 1;\n");
        git(repoB, "add", "a.ts");
        const { call } = setup(repo);

        expect(await call("bash", { command: `git -C ${repoB} commit -m "x"` })).toBeUndefined();
      });

      it("fails closed when the commit target repository cannot be resolved", async () => {
        const { call } = setup(repo);
        const result = await call("bash", { command: "git -C /no/such/secret-scan-repo commit -m x" });
        expect(result?.block).toBe(true);
        expect(result?.reason).toMatch(/could not resolve|Refusing to proceed/);
      });
    });
  });
});
