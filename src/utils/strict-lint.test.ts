import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rewriteLintCommand } from "./strict-lint.js";

let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `pi-harness-strict-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function scripts(value: Record<string, string>): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: value }));
}

const rewrite = (command: string) => rewriteLintCommand(command, dir);

describe("rewriteLintCommand: direct linter invocations", () => {
  it.each([
    ["eslint .", "eslint . --max-warnings 0", "eslint"],
    ["npx --no-install eslint .", "npx --no-install eslint . --max-warnings 0", "eslint"],
    ["next lint", "next lint --max-warnings 0", "next"],
    ["npx oxlint", "npx oxlint --deny-warnings", "oxlint"],
    ["npx --no-install oxlint --quiet", "npx --no-install oxlint --quiet --deny-warnings", "oxlint"],
    ["biome check .", "biome check . --error-on-warnings", "biome"],
    ["npx @biomejs/biome lint src", "npx @biomejs/biome lint src --error-on-warnings", "biome"],
    ["bundle exec rubocop", "bundle exec rubocop --fail-level refactor", "rubocop"],
    ["bin/rubocop $(ls -d app/models 2>/dev/null)", "bin/rubocop $(ls -d app/models 2>/dev/null) --fail-level refactor", "rubocop"],
    ["eslint . 2>&1", "eslint . --max-warnings 0 2>&1", "eslint"],
  ])("%s -> %s", (input, expected, tool) => {
    const result = rewrite(input);
    expect(result.command).toBe(expected);
    expect(result.applied).toEqual([tool]);
  });

  it("leaves the command alone when the flag is already present", () => {
    expect(rewrite("eslint --max-warnings 0 .")).toEqual({ command: "eslint --max-warnings 0 .", applied: [], skipped: [] });
    expect(rewrite("oxlint --deny-warnings").command).toBe("oxlint --deny-warnings");
    expect(rewrite("rubocop --fail-level=error").command).toBe("rubocop --fail-level=error");
  });

  it("does not touch tools that have no warnings", () => {
    for (const command of ["prettier --check .", "tsc --noEmit", "vitest run"]) {
      const result = rewrite(command);
      expect(result.command).toBe(command);
      expect(result.applied).toEqual([]);
    }
  });

  it("does not treat `next build` or `biome format` as lint", () => {
    expect(rewrite("next build").command).toBe("next build");
    expect(rewrite("biome format .").command).toBe("biome format .");
  });

  it("rewrites only the lint segment of a chained command and keeps the rest byte for byte", () => {
    const prettier =
      `{ files=""; for f in $(git ls-files -m -o --exclude-standard); do [ -f "$f" ] && files="$files $f"; done; ` +
      `[ -z "$files" ] || npx --no-install prettier --check --ignore-unknown $files; }`;
    const result = rewrite(`npx --no-install oxlint && ${prettier}`);
    expect(result.command).toBe(`npx --no-install oxlint --deny-warnings && ${prettier}`);
    expect(result.applied).toEqual(["oxlint"]);
  });

  it("handles a brace group around the linter", () => {
    expect(rewrite("{ eslint .; }").command).toBe("{ eslint . --max-warnings 0; }");
  });
});

describe("rewriteLintCommand: package-manager scripts", () => {
  it("resolves the script body to pick the linter, and uses npm's `--` separator", () => {
    scripts({ lint: "oxlint" });
    expect(rewrite("npm run lint")).toMatchObject({ command: "npm run lint -- --deny-warnings", applied: ["oxlint"] });
    scripts({ lint: "eslint" });
    expect(rewrite("npm run lint")).toMatchObject({ command: "npm run lint -- --max-warnings 0", applied: ["eslint"] });
  });

  it("does not add `--` for pnpm, yarn or bun, which disagree with npm about it", () => {
    scripts({ lint: "eslint ." });
    for (const command of ["pnpm lint", "pnpm run lint", "yarn lint", "bun run lint"]) {
      expect(rewrite(command).command).toBe(`${command} --max-warnings 0`);
    }
  });

  it("does not add a second `--` when the command already has one", () => {
    scripts({ lint: "eslint ." });
    expect(rewrite("npm run lint -- --fix").command).toBe("npm run lint -- --fix --max-warnings 0");
  });

  it("skips a script that chains several commands, because forwarded flags would land on the wrong one", () => {
    scripts({ lint: "eslint . && tsc --noEmit" });
    const result = rewrite("npm run lint");
    expect(result.command).toBe("npm run lint");
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]).toMatch(/several commands/);
  });

  it("skips an unknown script or a missing package.json without changing the command", () => {
    scripts({ lint: "my-custom-linter" });
    expect(rewrite("npm run lint")).toMatchObject({ command: "npm run lint", applied: [] });
    rmSync(join(dir, "package.json"));
    expect(rewrite("npm run lint")).toMatchObject({ command: "npm run lint", applied: [] });
  });
});
