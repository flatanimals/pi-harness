import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  freezeReferenceSuite,
  hashFrozenReferenceSuite,
  runFrozenReferenceTests,
  validateOverlayDest,
} from "./reference-tests.js";
import {
  setActivePiChildEnv,
  setActiveRunChildEnv,
} from "./child-env.js";

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

describe("validateOverlayDest", () => {
  it("accepts relative files inside the tree", () => {
    expect(validateOverlayDest("test/reference.test.js")).toBeNull();
  });

  it.each(["../escape.js", "/tmp/escape.js", ".git/config", "nested/.git/hooks", "..", "ref\0.js", "__proto__", "constructor", "prototype"])(
    "rejects unsafe overlay path %s",
    (dest) => {
      expect(validateOverlayDest(dest)).toBeTruthy();
    }
  );
});

describe("freezeReferenceSuite", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ref-freeze-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("hashes sorted overlay bytes and command definitions", () => {
    mkdirSync(join(root, "suite"), { recursive: true });
    writeFileSync(join(root, "suite", "b.js"), "b\n");
    writeFileSync(join(root, "suite", "a.js"), "a\n");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        dir: "suite",
        commands: [{ command: "node a.js" }],
      },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    expect(frozen.suite.files.map((f) => f.dest)).toEqual(["a.js", "b.js"]);
    expect(frozen.suite.sha256).toBe(
      hashFrozenReferenceSuite(frozen.suite.files, frozen.suite.commands)
    );
    expect(frozen.suite.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not change the digest after source files are rewritten", () => {
    mkdirSync(join(root, "suite"), { recursive: true });
    writeFileSync(join(root, "suite", "ref.js"), "original\n");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: { dir: "suite", commands: [{ command: "true" }] },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    const before = frozen.suite.sha256;
    writeFileSync(join(root, "suite", "ref.js"), "tampered\n");
    expect(frozen.suite.files[0]?.bytes.toString()).toBe("original\n");
    expect(frozen.suite.sha256).toBe(before);
  });

  it("fails closed on path traversal, .git targets, and source symlinks", () => {
    writeFileSync(join(root, "outside.js"), "nope\n");
    const traversal = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { "../outside.js": "outside.js" },
        commands: [{ command: "true" }],
      },
    });
    expect(traversal.ok).toBe(false);

    const gitTarget = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { ".git/config": "outside.js" },
        commands: [{ command: "true" }],
      },
    });
    expect(gitTarget.ok).toBe(false);

    symlinkSync(join(root, "outside.js"), join(root, "link.js"));
    const symlink = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { "ref.js": "link.js" },
        commands: [{ command: "true" }],
      },
    });
    expect(symlink.ok).toBe(false);
  });

  it("rejects a files map source that traverses an intermediate directory symlink", () => {
    mkdirSync(join(root, "real"), { recursive: true });
    writeFileSync(join(root, "real", "ref.js"), "ok\n");
    symlinkSync(join(root, "real"), join(root, "linkdir"));
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { "ref.js": "linkdir/ref.js" },
        commands: [{ command: "true" }],
      },
    });
    expect(frozen.ok).toBe(false);
    if (frozen.ok) return;
    expect(frozen.error).toMatch(/symlink/);
  });

  it("rejects NUL overlay destinations", () => {
    writeFileSync(join(root, "ref.js"), "ok\n");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { "ref\0.js": "ref.js" },
        commands: [{ command: "true" }],
      },
    });
    expect(frozen.ok).toBe(false);
    if (frozen.ok) return;
    expect(frozen.error).toMatch(/NUL|control/);
  });

  it("rejects prototype overlay destination keys", () => {
    writeFileSync(join(root, "ref.js"), "ok\n");
    for (const dest of ["__proto__", "constructor", "prototype"]) {
      const frozen = freezeReferenceSuite({
        repoRoot: root,
        config: {
          files: { [dest]: "ref.js" },
          commands: [{ command: "true" }],
        },
      });
      expect(frozen.ok).toBe(false);
    }
  });

  it("changes referenceSuiteSha256 when checks.defaultTimeout changes for commands that omit timeout", () => {
    const config = { commands: [{ command: "true" }] };
    const first = freezeReferenceSuite({
      repoRoot: root,
      config,
      defaultTimeoutMs: 300_000,
    });
    const second = freezeReferenceSuite({
      repoRoot: root,
      config,
      defaultTimeoutMs: 5_000,
    });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !first.suite || !second.ok || !second.suite) return;
    expect(first.suite.commands[0]?.timeout).toBe(300_000);
    expect(second.suite.commands[0]?.timeout).toBe(5_000);
    expect(first.suite.sha256).not.toBe(second.suite.sha256);
  });

  it("applies --reference-timeout as the default for suite commands that omit timeout", () => {
    const suitePath = join(root, "suite.json");
    writeFileSync(
      suitePath,
      JSON.stringify({
        commands: [{ command: "true" }, { command: "true", timeout: 8_000 }],
      })
    );
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      cli: { suitePath, commands: [], timeoutMs: 4_000 },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    expect(frozen.suite.commands).toEqual([
      { command: "true", timeout: 4_000 },
      { command: "true", timeout: 8_000 },
    ]);
  });
});

describe("runFrozenReferenceTests", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ref-run-"));
    git(root, "init");
    git(root, "config", "user.email", "ref@example.com");
    git(root, "config", "user.name", "Ref");
    writeFileSync(join(root, "tracked.txt"), "v1\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-m", "init");
  });

  afterEach(() => {
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
    spawnSync("git", ["worktree", "prune"], { cwd: root });
    rmSync(root, { recursive: true, force: true });
  });

  it("overlays frozen files in a detached worktree and leaves the branch clean", async () => {
    mkdirSync(join(root, "suite"), { recursive: true });
    writeFileSync(join(root, "suite", "ref.js"), "console.log('frozen')\n");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        dir: "suite",
        commands: [{ command: "test -f ref.js && grep frozen ref.js" }],
      },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    writeFileSync(join(root, "suite", "ref.js"), "tampered\n");
    const head = git(root, "rev-parse", "HEAD").trim();
    const result = await runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
    expect(result.failed).toEqual([]);
    expect(git(root, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("ref.js");
    expect(readFileSync(join(root, "tracked.txt"), "utf-8")).toBe("v1\n");
    expect(existsSync(join(root, "ref.js"))).toBe(false);
  });

  it("fails closed when an overlay destination is a symlink escaping the tree", async () => {
    writeFileSync(join(root, "outside.txt"), "secret\n");
    symlinkSync(join(root, "outside.txt"), join(root, "escape.txt"));
    git(root, "add", "escape.txt");
    git(root, "commit", "-m", "symlink");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        files: { "escape.txt": "outside.txt" },
        commands: [{ command: "true" }],
      },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    const head = git(root, "rev-parse", "HEAD").trim();
    const result = await runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
    expect(result.failed.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "outside.txt"), "utf-8")).toBe("secret\n");
  });

  it("runs commands with a scrubbed child env", async () => {
    const originalOpenAi = process.env.OPENAI_API_KEY;
    const originalGithub = process.env.GITHUB_TOKEN;
    const originalAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.OPENAI_API_KEY = "sk-ref-test";
    process.env.GITHUB_TOKEN = "gh-ref-test";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-ref-test";
    setActiveRunChildEnv({ PATH: process.env.PATH, HOME: process.env.HOME });
    setActivePiChildEnv({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OPENAI_API_KEY: "sk-ref-test",
    });
    try {
      const dump = join(root, "env.json");
      const frozen = freezeReferenceSuite({
        repoRoot: root,
        config: {
          commands: [
            {
              command: `node -e 'require("fs").writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env))'`,
            },
          ],
        },
      });
      expect(frozen.ok).toBe(true);
      if (!frozen.ok || !frozen.suite) return;
      const head = git(root, "rev-parse", "HEAD").trim();
      const result = await runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
      expect(result.failed).toEqual([]);
      const env = JSON.parse(readFileSync(dump, "utf-8")) as Record<string, string>;
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    } finally {
      if (originalOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAi;
      if (originalGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalGithub;
      if (originalAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = originalAws;
    }
  });

  it("kills a SIGTERM-ignoring command near the timeout", async () => {
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: { commands: [{ command: "trap '' TERM; sleep 10", timeout: 1000 }] },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    const head = git(root, "rev-parse", "HEAD").trim();
    const started = Date.now();
    const result = await runFrozenReferenceTests({
      repoRoot: root,
      commit: head,
      suite: frozen.suite,
    });
    const elapsed = Date.now() - started;
    expect(result.failed.length).toBeGreaterThan(0);
    expect(result.failed[0]?.error).toMatch(/timed out/);
    expect(elapsed).toBeLessThan(5_000);
  }, 60_000);

  it("kills background children so no orphan survives a timeout", async () => {
    const pidFile = join(root, "orphan.pid");
    const frozen = freezeReferenceSuite({
      repoRoot: root,
      config: {
        commands: [
          {
            command: `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`,
            timeout: 1000,
          },
        ],
      },
    });
    expect(frozen.ok).toBe(true);
    if (!frozen.ok || !frozen.suite) return;
    const head = git(root, "rev-parse", "HEAD").trim();
    const result = await runFrozenReferenceTests({
      repoRoot: root,
      commit: head,
      suite: frozen.suite,
    });
    expect(result.failed.length).toBeGreaterThan(0);
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf-8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    const deadline = Date.now() + 2_000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive).toBe(false);
  }, 60_000);

  it("returns a failed overlay result for a NUL destination instead of throwing", async () => {
    const head = git(root, "rev-parse", "HEAD").trim();
    const result = await runFrozenReferenceTests({
      repoRoot: root,
      commit: head,
      suite: {
        files: [{ dest: "ref\0.js", bytes: Buffer.from("nope\n") }],
        commands: [{ command: "true", timeout: 1000 }],
        sha256: "0".repeat(64),
      },
    });
    expect(result.failed.length).toBeGreaterThan(0);
    expect(result.failed[0]?.command).toBe("(overlay)");
    expect(result.failed[0]?.error).toMatch(/NUL|control/);
  });
});
