import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const BIN = resolve(__dirname, "../../bin/pi-harness.mjs");

describe("bin/pi-harness.mjs", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // npm links the bin as node_modules/.bin/pi-harness; argv[1] is that symlink.
  it("runs init exactly once and exits 0 when invoked through a symlink named pi-harness", () => {
    dir = mkdtempSync(join(tmpdir(), "pi-bin-"));
    const project = join(dir, "app");
    mkdirSync(project);
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app", scripts: { test: "echo ok" } }));
    const link = join(dir, "pi-harness");
    symlinkSync(BIN, link);

    const result = spawnSync(process.execPath, [link, "init", "--yes", "--no-hooks", "--dir", project], { encoding: "utf-8" });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.match(/^pi-harness init$/gm)).toHaveLength(1);
    expect(result.stderr).not.toContain("already exists");
    expect(existsSync(join(project, ".pi", "harness.json"))).toBe(true);
  });
});
