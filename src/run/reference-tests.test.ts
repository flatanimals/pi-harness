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

  it.each(["../escape.js", "/tmp/escape.js", ".git/config", "nested/.git/hooks", ".."])(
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

  it("overlays frozen files in a detached worktree and leaves the branch clean", () => {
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
    const result = runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
    expect(result.failed).toEqual([]);
    expect(git(root, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("ref.js");
    expect(readFileSync(join(root, "tracked.txt"), "utf-8")).toBe("v1\n");
    expect(existsSync(join(root, "ref.js"))).toBe(false);
  });

  it("fails closed when an overlay destination is a symlink escaping the tree", () => {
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
    const result = runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
    expect(result.failed.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "outside.txt"), "utf-8")).toBe("secret\n");
  });

  it("runs commands with a scrubbed child env", () => {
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
      const result = runFrozenReferenceTests({ repoRoot: root, commit: head, suite: frozen.suite });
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
});
