/**
 * Unit tests for the init command.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { detectStack, scaffold, ensureGitignoreEntries } from "./init.js";

function createTempDir(): string {
  const dir = join(tmpdir(), `pi-harness-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupTempDir(dir: string): void {
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("detectStack", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("detects Node.js from package.json", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-node-app",
      dependencies: { express: "^4.0.0" },
    }));

    const result = detectStack(tempDir);
    expect(result).not.toBeNull();
    expect(result!.pack).toBe("node");
    expect(result!.reason).toContain("package.json");
  });

  it("detects Next.js from package.json with next dependency", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^14.0.0", react: "^18.0.0" },
    }));

    const result = detectStack(tempDir);
    expect(result).not.toBeNull();
    expect(result!.pack).toBe("next");
    expect(result!.reason).toContain("next");
  });

  it("detects Next.js with vitest", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^14.0.0" },
      devDependencies: { vitest: "^2.0.0" },
    }));

    const result = detectStack(tempDir);
    expect(result!.pack).toBe("next");
    expect(result!.details.testRunner).toBe("vitest");
  });

  it("detects Next.js with prisma", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^14.0.0", "@prisma/client": "^5.0.0" },
      devDependencies: { prisma: "^5.0.0" },
    }));

    const result = detectStack(tempDir);
    expect(result!.pack).toBe("next");
    expect((result!.details as { orm: string }).orm).toBe("prisma");
  });

  it("detects Rails from Gemfile + config/application.rb", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
      source 'https://rubygems.org'
      gem 'rails', '~> 7.0'
      gem 'rspec-rails', group: :test
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
      module MyRailsApp
        class Application < Rails::Application
        end
      end
    `);

    const result = detectStack(tempDir);
    expect(result).not.toBeNull();
    expect(result!.pack).toBe("rails");
    expect(result!.reason).toContain("Gemfile");
    expect(result!.details.testRunner).toBe("rspec");
  });

  it("detects Rails with minitest (no rspec)", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
      source 'https://rubygems.org'
      gem 'rails', '~> 7.0'
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
      module MyApp
        class Application < Rails::Application
        end
      end
    `);

    const result = detectStack(tempDir);
    expect(result!.pack).toBe("rails");
    expect(result!.details.testRunner).toBe("minitest");
  });

  it("returns null for empty directory", () => {
    const result = detectStack(tempDir);
    expect(result).toBeNull();
  });

  it("returns null for Gemfile without config/application.rb", () => {
    writeFileSync(join(tempDir, "Gemfile"), "source 'https://rubygems.org'");

    const result = detectStack(tempDir);
    expect(result).toBeNull();
  });

  it("detects Node.js with TypeScript", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-ts-app",
      devDependencies: { typescript: "^5.0.0" },
    }));

    const result = detectStack(tempDir);
    expect(result!.pack).toBe("node");
    expect((result!.details as { hasTypeScript: boolean }).hasTypeScript).toBe(true);
  });
});

describe("scaffold", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("scaffolds Node.js project", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-node-app",
      scripts: { test: "vitest", lint: "eslint ." },
    }));

    const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(result.errors).toHaveLength(0);
    expect(result.filesWritten).toContain(join(tempDir, ".pi", "harness.json"));
    expect(result.filesWritten).toContain(join(tempDir, "AGENTS.md"));
    expect(existsSync(join(tempDir, ".pi", "harness.json"))).toBe(true);
    expect(existsSync(join(tempDir, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(tempDir, "docs", "plans"))).toBe(true);
  });

  it("scaffolds Next.js project", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^14.0.0" },
      scripts: { test: "vitest", lint: "next lint", typecheck: "tsc --noEmit" },
    }));

    const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(result.errors).toHaveLength(0);
    expect(existsSync(join(tempDir, ".pi", "harness.json"))).toBe(true);

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components.length).toBeGreaterThan(1);
    expect(config.protectedPaths).toContain("next.config.js");
  });

  it("generates Next.js types before type-checking when there is no typecheck script", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^16.0.0" },
      devDependencies: { typescript: "^5" },
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].typecheck.command).toBe(
      "npx --no-install next typegen >/dev/null 2>&1; npx tsc --noEmit"
    );
  });

  it("uses the project's typecheck script on Next.js when there is one", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^16.0.0" },
      scripts: { typecheck: "tsc --noEmit" },
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].typecheck.command).toBe("npm run typecheck");
  });

  it("scaffolds Rails project", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
      gem 'rails'
      gem 'rspec-rails'
      gem 'rubocop'
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
      module MyRailsApp
        class Application < Rails::Application
        end
      end
    `);

    const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(result.errors).toHaveLength(0);
    expect(existsSync(join(tempDir, ".pi", "harness.json"))).toBe(true);

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.protectedPaths).toContain("db/schema.rb");
    expect(config.protectedPaths).toContain("config/master.key");
  });

  it("refuses to overwrite without --force", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "test" }));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(join(tempDir, ".pi", "harness.json"), "{}");

    const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain("--force");
  });

  it("overwrites with --force", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "test",
      scripts: { test: "vitest" },
    }));
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(join(tempDir, ".pi", "harness.json"), '{"old": true}');
    writeFileSync(join(tempDir, "AGENTS.md"), "# Old");

    const result = scaffold(tempDir, { yes: true, force: true, dir: tempDir });

    expect(result.errors).toHaveLength(0);
    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.old).toBeUndefined();
    expect(config.components).toBeDefined();
  });

  it("allows pack override", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "test" }));

    const result = scaffold(tempDir, { pack: "next", yes: true, force: false, dir: tempDir });

    expect(result.errors).toHaveLength(0);
    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components.some((c: { name: string }) => c.name === "ui")).toBe(true);
  });

  it("validates harness.json against schema", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "test" }));

    const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(result.errors).toHaveLength(0);

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.$schema).toBeDefined();
    expect(config.components).toBeInstanceOf(Array);
    expect(config.approval.mode).toBe("required");
  });

  it("includes project name in AGENTS.md", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "awesome-project" }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const agents = readFileSync(join(tempDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("awesome-project");
  });

  it("appends pack fragment to AGENTS.md", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "my-next-app",
      dependencies: { next: "^14.0.0" },
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const agents = readFileSync(join(tempDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("Next.js");
    expect(agents).toContain("Server Components");
  });

  it("copies plan template", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "test" }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    expect(existsSync(join(tempDir, "docs", "plans", "000-template.md"))).toBe(true);
  });

  it("removes lint command if no lint script", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "test",
      scripts: { test: "vitest" },
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].lint).toBeUndefined();
  });

  it("removes typecheck command if no TypeScript", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "test",
      scripts: { test: "vitest" },
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].typecheck).toBeUndefined();
  });

  describe("check commands on a fresh Rails app", () => {
    // `rails new` creates test/models, test/controllers and test/integration
    // but not test/jobs, test/lib or app/services. The stand-in bin scripts
    // fail on a missing path like the real tools do, and echo what they ran.
    function freshRailsApp(extraGemfile = "gem 'rubocop-rails-omakase', require: false"): void {
      writeFileSync(join(tempDir, "Gemfile"), `source 'https://rubygems.org'\ngem 'rails', '~> 8.0'\n${extraGemfile}\n`);
      mkdirSync(join(tempDir, "config"), { recursive: true });
      writeFileSync(join(tempDir, "config", "application.rb"), "module MyApp\n  class Application < Rails::Application\n  end\nend\n");
      mkdirSync(join(tempDir, "bin"), { recursive: true });
      const tool = '#!/bin/sh\nif [ "$1" = test ]; then shift; fi\nfor p in "$@"; do [ -e "$p" ] || { echo "missing $p" >&2; exit 2; }; done\necho "ran $*"\n';
      for (const name of ["rails", "rubocop"]) {
        writeFileSync(join(tempDir, "bin", name), tool, { mode: 0o755 });
      }
      for (const d of ["app/models", "app/controllers", "app/jobs", "lib", "test/models", "test/controllers", "test/integration"]) {
        mkdirSync(join(tempDir, d), { recursive: true });
      }
    }

    const runCheck = (command: string) =>
      spawnSync("sh", ["-c", command], { cwd: tempDir, encoding: "utf-8" });

    it("generates minitest commands", () => {
      freshRailsApp();
      scaffold(tempDir, { yes: true, force: false, dir: tempDir });

      const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
      const byName = (n: string) => config.components.find((c: { name: string }) => c.name === n);

      expect(byName("models").test.command).toMatch(/^bin\/rails test \$\(ls -d test\/models\b/);
      expect(byName("controllers").test.command).toContain("test/controllers test/integration");
      expect(byName("services").test.command).toContain("test/services test/jobs");
      expect(byName("services").lint.command).toMatch(/^bin\/rubocop \$\(ls -d app\/services app\/jobs\b/);
      expect(byName("lib").test.command).toContain("test/lib");
    });

    it("every generated check exits 0 even though test/jobs, test/lib and app/services do not exist", () => {
      freshRailsApp();
      scaffold(tempDir, { yes: true, force: false, dir: tempDir });

      const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
      for (const comp of config.components) {
        for (const kind of ["test", "lint"] as const) {
          const result = runCheck(comp[kind].command);
          expect(result.status, `${comp.name} ${kind}: ${result.stderr}`).toBe(0);
        }
      }
    });

    it("passes only the existing directories to the tool, and narrows as more appear", () => {
      freshRailsApp();
      scaffold(tempDir, { yes: true, force: false, dir: tempDir });
      const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
      const services = config.components.find((c: { name: string }) => c.name === "services");

      expect(runCheck(services.lint.command).stdout.trim()).toBe("ran app/jobs");
      expect(runCheck(services.test.command).stdout.trim()).toBe("ran");

      mkdirSync(join(tempDir, "app", "services"), { recursive: true });
      mkdirSync(join(tempDir, "test", "services"), { recursive: true });
      expect(runCheck(services.lint.command).stdout.trim()).toBe("ran app/jobs app/services");
      expect(runCheck(services.test.command).stdout.trim()).toBe("ran test/services");
    });
  });

  describe("pre-commit hook prerequisite", () => {
    const originalPath = process.env.PATH;
    afterEach(() => {
      process.env.PATH = originalPath;
    });

    function railsRepo(): void {
      writeFileSync(join(tempDir, "Gemfile"), "source 'https://rubygems.org'\ngem 'rails'\n");
      mkdirSync(join(tempDir, "config"), { recursive: true });
      writeFileSync(join(tempDir, "config", "application.rb"), "module MyApp; end\n");
      spawnSync("git", ["init", "-q"], { cwd: tempDir });
    }

    it("warns that commits will fail when no pi-harness binary is reachable", () => {
      railsRepo();
      process.env.PATH = join(tempDir, "empty");
      const result = scaffold(tempDir, { yes: true, force: false, dir: tempDir });
      expect(result.hookWarning).toMatch(/every commit will fail/);
      expect(result.hookWarning).toContain("npm install -g ./pi-harness");
      expect(result.hookWarning).toContain("git clone https://github.com/flatanimals/pi-harness.git");
      expect(result.hookWarning).not.toContain("not yet published");
      expect(result.hookWarning).not.toContain("npx @flatanimals/pi-harness");
    });

    it("does not warn when pi-harness is on PATH", () => {
      railsRepo();
      mkdirSync(join(tempDir, "gbin"), { recursive: true });
      writeFileSync(join(tempDir, "gbin", "pi-harness"), "");
      process.env.PATH = join(tempDir, "gbin");
      expect(scaffold(tempDir, { yes: true, force: false, dir: tempDir }).hookWarning).toBeUndefined();
    });

    it("does not warn with --no-hooks", () => {
      railsRepo();
      process.env.PATH = join(tempDir, "empty");
      expect(scaffold(tempDir, { yes: true, force: false, dir: tempDir, noHooks: true }).hookWarning).toBeUndefined();
    });
  });

  it("uses bundle exec rubocop when no bin/rubocop exists", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
source 'https://rubygems.org'
gem 'rails', '~> 7.0'
gem 'rubocop'
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
module MyApp
  class Application < Rails::Application
  end
end
    `);
    mkdirSync(join(tempDir, "bin"), { recursive: true });
    writeFileSync(join(tempDir, "bin", "rails"), "#!/usr/bin/env ruby\n");

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    const models = config.components.find((c: { name: string }) => c.name === "models");
    expect(models.lint.command).toMatch(/^bundle exec rubocop \$\(ls -d app\/models/);
  });

  it("omits lint when no rubocop in Gemfile", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
source 'https://rubygems.org'
gem 'rails', '~> 7.0'
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
module MyApp
  class Application < Rails::Application
  end
end
    `);
    mkdirSync(join(tempDir, "bin"), { recursive: true });
    writeFileSync(join(tempDir, "bin", "rails"), "#!/usr/bin/env ruby\n");

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    const models = config.components.find((c: { name: string }) => c.name === "models");
    expect(models.lint).toBeUndefined();
  });

  it("adds typecheck with npx tsc when TypeScript present but no script", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "test",
      devDependencies: { typescript: "^5.0.0" },
      scripts: { test: "vitest" },
    }));
    writeFileSync(join(tempDir, "tsconfig.json"), "{}");

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].typecheck.command).toBe("npx tsc --noEmit");
  });

  it("omits test command when no test runner detected", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({
      name: "test",
      dependencies: {},
      scripts: {},
    }));

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));
    expect(config.components[0].test).toBeUndefined();
  });
});

describe("init --strict", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  const harness = () => JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));

  const projects: Array<[string, () => void]> = [
    ["node", () => writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "n", scripts: { lint: "eslint ." } }))],
    ["next", () => writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "x", dependencies: { next: "^15" }, scripts: { lint: "eslint" } }))],
    ["react", () => writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "r", dependencies: { react: "^19", "react-dom": "^19" }, scripts: { lint: "oxlint" } }))],
    ["rails", () => {
      writeFileSync(join(tempDir, "Gemfile"), "gem 'rails'\ngem 'rubocop'\n");
      mkdirSync(join(tempDir, "config"), { recursive: true });
      writeFileSync(join(tempDir, "config", "application.rb"), "module App\nend\n");
    }],
  ];

  for (const [pack, create] of projects) {
    it(`${pack}: writes no checks.strict by default`, () => {
      create();
      expect(scaffold(tempDir, { yes: true, force: false, dir: tempDir, noHooks: true }).errors).toEqual([]);
      expect(harness().checks.strict).toBeUndefined();
    });

    it(`${pack}: --strict writes checks.strict true and leaves the lint commands unchanged`, () => {
      create();
      scaffold(tempDir, { yes: true, force: false, dir: tempDir, noHooks: true });
      const before = harness().components.map((c: { lint?: unknown }) => c.lint);
      rmSync(join(tempDir, ".pi"), { recursive: true, force: true });
      rmSync(join(tempDir, "AGENTS.md"), { force: true });

      expect(scaffold(tempDir, { yes: true, force: false, dir: tempDir, noHooks: true, strict: true }).errors).toEqual([]);
      expect(harness().checks.strict).toBe(true);
      expect(harness().components.map((c: { lint?: unknown }) => c.lint)).toEqual(before);
    });
  }

  it("the CLI flag --strict is accepted", () => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "n" }));
    const r = spawnSync("npx", ["tsx", "src/cli/init.ts", "--yes", "--no-hooks", "--strict", tempDir], {
      cwd: join(__dirname, "../.."),
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(harness().checks.strict).toBe(true);
  });
});

describe("run-log .gitignore entry", () => {
  let tempDir: string;
  const gitignore = () => readFileSync(join(tempDir, ".gitignore"), "utf-8");
  const scaffoldNode = (force = false) => {
    writeFileSync(join(tempDir, "package.json"), JSON.stringify({ name: "app", scripts: { test: "vitest" } }));
    return scaffold(tempDir, { yes: true, force, dir: tempDir, noHooks: true });
  };

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("creates .gitignore with the run-log dir when none exists", () => {
    const result = scaffoldNode();
    expect(gitignore()).toBe("# pi-harness run logs\n.pi/runs/\n");
    expect(result.filesWritten).toContain(join(tempDir, ".gitignore"));
  });

  it("appends to an existing .gitignore, preserving its content", () => {
    writeFileSync(join(tempDir, ".gitignore"), "node_modules/\ndist/");
    scaffoldNode();
    expect(gitignore()).toBe("node_modules/\ndist/\n\n# pi-harness run logs\n.pi/runs/\n");
  });

  it("is idempotent across repeated init --force", () => {
    scaffoldNode();
    const result = scaffoldNode(true);
    expect(gitignore().match(/\.pi\/runs\//g)).toHaveLength(1);
    expect(result.filesWritten).not.toContain(join(tempDir, ".gitignore"));
  });

  it.each([".pi/runs", "/.pi/runs/", ".pi/", ".pi"])("does not add an entry already covered by %j", (existing) => {
    writeFileSync(join(tempDir, ".gitignore"), `${existing}\n`);
    scaffoldNode();
    expect(gitignore()).toBe(`${existing}\n`);
  });

  it("does not treat a commented-out entry as present", () => {
    writeFileSync(join(tempDir, ".gitignore"), "# .pi/runs/\n");
    scaffoldNode();
    expect(gitignore()).toContain("\n.pi/runs/\n");
  });

  it("does not touch .gitignore when init refuses to overwrite", () => {
    mkdirSync(join(tempDir, ".pi"), { recursive: true });
    writeFileSync(join(tempDir, ".pi", "harness.json"), "{}");
    const result = scaffoldNode();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(tempDir, ".gitignore"))).toBe(false);
  });
});

describe("ensureGitignoreEntries", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("adds only the missing entries", () => {
    writeFileSync(join(tempDir, ".gitignore"), "logs/\n");
    expect(ensureGitignoreEntries(tempDir, ["logs/", "tmp/"])).toBe(true);
    expect(readFileSync(join(tempDir, ".gitignore"), "utf-8")).toBe("logs/\n\n# pi-harness run logs\ntmp/\n");
  });

  it("returns false when nothing is missing", () => {
    writeFileSync(join(tempDir, ".gitignore"), "tmp/\n");
    expect(ensureGitignoreEntries(tempDir, ["tmp/"])).toBe(false);
  });
});
