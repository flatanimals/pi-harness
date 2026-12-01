/**
 * Unit tests for the init command.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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

  it("generates correct minitest commands for fresh Rails app", () => {
    writeFileSync(join(tempDir, "Gemfile"), `
source 'https://rubygems.org'
gem 'rails', '~> 8.0'
gem 'rubocop-rails-omakase', require: false
    `);
    mkdirSync(join(tempDir, "config"), { recursive: true });
    writeFileSync(join(tempDir, "config", "application.rb"), `
module MyApp
  class Application < Rails::Application
    config.load_defaults 8.0
  end
end
    `);
    mkdirSync(join(tempDir, "bin"), { recursive: true });
    writeFileSync(join(tempDir, "bin", "rails"), "#!/usr/bin/env ruby\n");
    writeFileSync(join(tempDir, "bin", "rubocop"), "#!/usr/bin/env ruby\n");
    mkdirSync(join(tempDir, "test", "models"), { recursive: true });
    mkdirSync(join(tempDir, "test", "controllers"), { recursive: true });
    mkdirSync(join(tempDir, "test", "integration"), { recursive: true });
    mkdirSync(join(tempDir, "test", "jobs"), { recursive: true });
    mkdirSync(join(tempDir, "test", "lib"), { recursive: true });

    scaffold(tempDir, { yes: true, force: false, dir: tempDir });

    const config = JSON.parse(readFileSync(join(tempDir, ".pi", "harness.json"), "utf-8"));

    const models = config.components.find((c: { name: string }) => c.name === "models");
    expect(models.test.command).toBe("bin/rails test test/models");
    expect(models.lint.command).toBe("bin/rubocop app/models");

    const controllers = config.components.find((c: { name: string }) => c.name === "controllers");
    expect(controllers.test.command).toBe("bin/rails test test/controllers test/integration");
    expect(controllers.lint.command).toBe("bin/rubocop app/controllers");

    const services = config.components.find((c: { name: string }) => c.name === "services");
    expect(services.test.command).toBe("bin/rails test test/jobs");
    expect(services.lint.command).toBe("bin/rubocop app/services app/jobs");

    const lib = config.components.find((c: { name: string }) => c.name === "lib");
    expect(lib.test.command).toBe("bin/rails test test/lib");
    expect(lib.lint.command).toBe("bin/rubocop lib");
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
    expect(models.lint.command).toBe("bundle exec rubocop app/models");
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
