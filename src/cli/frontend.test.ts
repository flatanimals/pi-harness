/**
 * Tests for the react pack and the frontend / tailwind overlays:
 * detection matrix, generated config, command selection, AGENTS.md composition.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { detectStack, scaffold } from "./init.js";
import { detectOverlays, detectTailwind } from "./frontend.js";

let dir: string;

beforeEach(() => {
  dir = join(tmpdir(), `pi-harness-fe-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const full = join(dir, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function pkg(value: Record<string, unknown>): void {
  write("package.json", JSON.stringify({ name: "fe-app", ...value }));
}

/** The shape of `npm create vite@latest -- --template react-ts`: solution-style tsconfig, `lint` script (ESLint here; newer templates use oxlint). */
function viteReactTs(extra: { deps?: Record<string, string>; devDeps?: Record<string, string>; scripts?: Record<string, string> } = {}): void {
  pkg({
    scripts: { dev: "vite", build: "tsc -b && vite build", lint: "eslint .", preview: "vite preview", ...extra.scripts },
    dependencies: { react: "^19.1.0", "react-dom": "^19.1.0", ...extra.deps },
    devDependencies: { typescript: "~5.8.3", vite: "^7.0.0", eslint: "^9.0.0", "@vitejs/plugin-react": "^4.0.0", ...extra.devDeps },
  });
  write("tsconfig.json", `{\n  "files": [],\n  "references": [\n    { "path": "./tsconfig.app.json" },\n    { "path": "./tsconfig.node.json" }\n  ]\n}\n`);
  write("vite.config.ts", "export default {};\n");
  write("eslint.config.js", "export default [];\n");
  write("index.html", "<!doctype html>");
}

function readHarness(): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, ".pi", "harness.json"), "utf-8"));
}

function agentsMd(): string {
  return readFileSync(join(dir, "AGENTS.md"), "utf-8");
}

function init(pack?: "node" | "next" | "react" | "rails") {
  return scaffold(dir, { yes: true, force: false, dir, noHooks: true, ...(pack ? { pack } : {}) });
}

describe("detection matrix", () => {
  it("react + vite -> react pack, frontend overlay only", () => {
    viteReactTs();
    const result = detectStack(dir)!;
    expect(result.pack).toBe("react");
    expect(result.reason).toContain("react");
    expect((result.details as { bundler: string }).bundler).toBe("vite");
    expect(result.overlays).toEqual({ names: ["frontend"] });
  });

  it("react + vite + tailwind v4 (plugin, import) -> react pack with tailwind v4", () => {
    viteReactTs({ deps: { tailwindcss: "^4.1.0" }, devDeps: { "@tailwindcss/vite": "^4.1.0" } });
    write("src/index.css", '@import "tailwindcss";\n');
    const result = detectStack(dir)!;
    expect(result.pack).toBe("react");
    expect(result.overlays).toEqual({ names: ["frontend", "tailwind"], tailwindVersion: "4" });
  });

  it("react + tailwind v3 (config file, @tailwind directives) -> tailwind v3", () => {
    viteReactTs({ devDeps: { tailwindcss: "^3.4.17", postcss: "^8", autoprefixer: "^10" } });
    write("tailwind.config.js", "export default { content: [] };\n");
    write("src/index.css", "@tailwind base;\n@tailwind components;\n@tailwind utilities;\n");
    expect(detectStack(dir)!.overlays).toEqual({ names: ["frontend", "tailwind"], tailwindVersion: "3" });
  });

  it("next + tailwind -> still the next pack, with frontend and tailwind overlays", () => {
    pkg({
      dependencies: { next: "^15.0.0", react: "^19.0.0", "react-dom": "^19.0.0" },
      devDependencies: { typescript: "^5", tailwindcss: "^4", "@tailwindcss/postcss": "^4" },
    });
    write("app/globals.css", '@import "tailwindcss";\n');
    const result = detectStack(dir)!;
    expect(result.pack).toBe("next");
    expect(result.overlays).toEqual({ names: ["frontend", "tailwind"], tailwindVersion: "4" });
  });

  it("next without react-dom listed is still next, and never react", () => {
    pkg({ dependencies: { next: "^14.0.0", react: "^18.0.0" } });
    expect(detectStack(dir)!.pack).toBe("next");
  });

  it("plain node (even with tailwind-looking files) does not match the react pack", () => {
    pkg({ dependencies: { express: "^4.0.0" } });
    write("tailwind.config.js", "module.exports = {};\n");
    const result = detectStack(dir)!;
    expect(result.pack).toBe("node");
    expect(result.overlays).toEqual({ names: [] });
  });

  it("react without react-dom (React Native style) is not react", () => {
    pkg({ dependencies: { react: "^19.0.0", "react-native": "^0.76.0" } });
    expect(detectStack(dir)!.pack).toBe("node");
  });

  it("vite without react (vue) is not react", () => {
    pkg({ dependencies: { vue: "^3.0.0" }, devDependencies: { vite: "^7.0.0" } });
    expect(detectStack(dir)!.pack).toBe("node");
  });

  it("a Rails app with a React frontend stays rails", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" } });
    write("Gemfile", "gem 'rails'\n");
    write("config/application.rb", "module App\nend\n");
    const result = detectStack(dir)!;
    expect(result.pack).toBe("rails");
    expect(result.overlays).toEqual({ names: [] });
  });

  it("detects Create React App as its own bundler", () => {
    pkg({ dependencies: { react: "^18", "react-dom": "^18", "react-scripts": "5.0.1" }, scripts: { start: "react-scripts start" } });
    expect((detectStack(dir)!.details as { bundler: string }).bundler).toBe("cra");
  });

  it("counts react and react-dom declared as peerDependencies (a component library)", () => {
    pkg({ peerDependencies: { react: ">=18", "react-dom": ">=18" }, devDependencies: { typescript: "^5" } });
    expect(detectStack(dir)!.pack).toBe("react");
  });

  it("frontend overlay is never attached to node or rails", () => {
    expect(detectOverlays(dir, "node")).toEqual({ names: [] });
    expect(detectOverlays(dir, "rails")).toEqual({ names: [] });
  });
});

describe("tailwind detection", () => {
  it("is not detected in a project without any signal", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" } });
    write("src/App.css", ".a { color: red }\n");
    expect(detectTailwind(dir)).toEqual({ detected: false, version: null });
  });

  it.each([
    ["@tailwindcss/vite only", { devDependencies: { "@tailwindcss/vite": "^4" } }, "4"],
    ["@tailwindcss/postcss only", { devDependencies: { "@tailwindcss/postcss": "^4" } }, "4"],
    ["tailwindcss ^4", { devDependencies: { tailwindcss: "^4.0.0" } }, "4"],
    ["tailwindcss ~3.4", { devDependencies: { tailwindcss: "~3.4.1" } }, "3"],
    ["tailwindcss ^3", { devDependencies: { tailwindcss: "^3" } }, "3"],
  ])("version from dependencies: %s", (_name, deps, expected) => {
    pkg(deps);
    expect(detectTailwind(dir)).toEqual({ detected: true, version: expected });
  });

  it("falls back to the CSS when the range is a tag", () => {
    pkg({ devDependencies: { tailwindcss: "latest" } });
    write("src/main.css", '@import "tailwindcss";\n');
    expect(detectTailwind(dir)).toEqual({ detected: true, version: "4" });
  });

  it("detects a v4 import without any dependency (monorepo hoisting)", () => {
    pkg({});
    write("src/styles/app.css", "@import 'tailwindcss/preflight';\n");
    expect(detectTailwind(dir)).toEqual({ detected: true, version: "4" });
  });

  it("treats a bare config file as v3", () => {
    pkg({});
    write("tailwind.config.ts", "export default {};\n");
    expect(detectTailwind(dir)).toEqual({ detected: true, version: "3" });
  });

  it("reports an unknown version for a tag with no other hint", () => {
    pkg({ devDependencies: { tailwindcss: "latest" } });
    expect(detectTailwind(dir)).toEqual({ detected: true, version: null });
  });

  it("does not scan node_modules", () => {
    pkg({});
    write("node_modules/some-lib/theme.css", '@import "tailwindcss";\n');
    expect(detectTailwind(dir)).toEqual({ detected: false, version: null });
  });
});

describe("react pack: generated config", () => {
  it("Vite react-ts template: typecheck uses tsc -b, lint uses the script, no test", () => {
    viteReactTs();
    expect(init().errors).toEqual([]);
    const config = readHarness();
    expect(config.components).toHaveLength(1);
    const app = config.components[0];
    expect(app.name).toBe("app");
    expect(app.paths).toEqual(expect.arrayContaining(["src/**", "index.html", "vite.config.*", "tailwind.config.*"]));
    expect(app.typecheck.command).toBe("npx --no-install tsc -b");
    expect(app.lint.command).toBe("npm run lint");
    expect(app.test).toBeUndefined();
  });

  it("omits every check the project cannot run", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" } });
    init();
    const app = readHarness().components[0];
    expect(app.test).toBeUndefined();
    expect(app.lint).toBeUndefined();
    expect(app.typecheck).toBeUndefined();
  });

  it("uses tsc --noEmit when tsconfig has no references", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" }, devDependencies: { typescript: "^5" } });
    write("tsconfig.json", '{ "compilerOptions": { "strict": true } }');
    init();
    expect(readHarness().components[0].typecheck.command).toBe("npx --no-install tsc --noEmit");
  });

  it("prefers a typecheck script", () => {
    viteReactTs({ scripts: { typecheck: "tsc -p tsconfig.app.json" } });
    init();
    expect(readHarness().components[0].typecheck.command).toBe("npm run typecheck");
  });

  it("does not run tsc when typescript is not installed", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" } });
    write("tsconfig.json", "{}");
    init();
    expect(readHarness().components[0].typecheck).toBeUndefined();
  });

  it("falls back to eslint when there is no lint script but a config exists", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" }, devDependencies: { eslint: "^9" } });
    write("eslint.config.js", "export default [];\n");
    init();
    expect(readHarness().components[0].lint.command).toBe("npx --no-install eslint .");
  });

  it("falls back to oxlint (the current create-vite lint tool) when there is no lint script", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" }, devDependencies: { oxlint: "^1" } });
    init();
    expect(readHarness().components[0].lint.command).toBe("npx --no-install oxlint");
  });

  it("does not invent an eslint check when eslint is installed without a config", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19" }, devDependencies: { eslint: "^9" } });
    init();
    expect(readHarness().components[0].lint).toBeUndefined();
  });

  describe("test command", () => {
    const base = { dependencies: { react: "^19", "react-dom": "^19" } };

    it.each([
      ["vitest", "npm test -- --run --passWithNoTests"],
      ["vitest run", "npm test -- --run --passWithNoTests"],
      ["jest", "npm test -- --passWithNoTests"],
      ["vitest run && playwright test", "npm test"],
      ["playwright test", "npm test"],
    ])("script %j -> %s", (script, expected) => {
      pkg({ ...base, scripts: { test: script }, devDependencies: { vitest: "^3" } });
      init();
      expect(readHarness().components[0].test.command).toBe(expected);
    });

    it("runs vitest directly when installed without a test script", () => {
      pkg({ ...base, devDependencies: { vitest: "^3" } });
      init();
      expect(readHarness().components[0].test.command).toBe("npx --no-install vitest run --passWithNoTests");
    });

    it("runs jest directly when installed without a test script", () => {
      pkg({ ...base, devDependencies: { jest: "^29" } });
      init();
      expect(readHarness().components[0].test.command).toBe("npx --no-install jest --passWithNoTests");
    });
  });

  describe("prettier", () => {
    it("adds a dirty-files-only prettier check when configured", () => {
      viteReactTs({ devDeps: { prettier: "^3" } });
      write(".prettierrc", "{}");
      init();
      const lint = readHarness().components[0].lint.command as string;
      expect(lint.startsWith("npm run lint && ")).toBe(true);
      expect(lint).toContain("prettier --check");
    });

    it("does not add it when prettier is installed but not configured", () => {
      viteReactTs({ devDeps: { prettier: "^3" } });
      init();
      expect(readHarness().components[0].lint.command).toBe("npm run lint");
    });

    it("the check passes on a clean tree and fails on a badly formatted dirty file", () => {
      pkg({ devDependencies: { prettier: "^3" }, dependencies: { react: "^19", "react-dom": "^19" } });
      write(".prettierrc", "{}");
      write("old.js", "const   a  =  1\n"); // unformatted but committed: must not fail the check
      init();
      const lint = readHarness().components[0].lint.command as string;
      const shell = lint.replace("npx --no-install prettier", "echo prettier");
      const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      git("init", "-q");
      git("add", "-A");
      git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

      // Stand-in for prettier: record which files the command would check
      const clean = spawnSync("sh", ["-c", shell], { cwd: dir, encoding: "utf8" });
      expect(clean.status).toBe(0);
      expect(clean.stdout).toBe("");

      write("src/new.ts", "const b = 2\n");
      rmSync(join(dir, "old.js"));
      const dirty = spawnSync("sh", ["-c", shell], { cwd: dir, encoding: "utf8" });
      expect(dirty.status).toBe(0);
      expect(dirty.stdout.trim()).toBe("prettier --check --ignore-unknown src/new.ts");
    });
  });

  it("a failing lint script fails the combined command even when the prettier part passes", () => {
    viteReactTs({ devDeps: { prettier: "^3" }, scripts: { lint: "exit 1" } });
    write(".prettierrc", "{}");
    init();
    const lint = readHarness().components[0].lint.command as string;
    // `exit 1` as the lint script stands in for npm run lint; prettier is stubbed to succeed
    const shell = lint.replace("npm run lint", "false").replace("npx --no-install prettier", "true");
    expect(spawnSync("sh", ["-c", shell], { cwd: dir }).status).not.toBe(0);
  });

  it("protects env files, lockfiles, vite config and build output", () => {
    viteReactTs();
    init();
    expect(readHarness().protectedPaths).toEqual(
      expect.arrayContaining([".env", ".env.*", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "vite.config.*", "dist/**", "coverage/**"])
    );
    expect(readHarness().protectedPaths).not.toContain("build/**");
  });

  it("also protects build/ for Create React App, and not public/ or vite-env.d.ts", () => {
    pkg({ dependencies: { react: "^19", "react-dom": "^19", "react-scripts": "5.0.1" } });
    init();
    const protectedPaths: string[] = readHarness().protectedPaths;
    expect(protectedPaths).toContain("build/**");
    expect(protectedPaths.some((p) => p.startsWith("public"))).toBe(false);
    expect(protectedPaths.some((p) => p.includes("vite-env"))).toBe(false);
  });

  it("passes schema validation and keeps secretScan and usage on", () => {
    viteReactTs();
    expect(init().errors).toEqual([]);
    const config = readHarness();
    expect(config.secretScan.enabled).toBe(true);
    expect(config.usage.enabled).toBe(true);
  });
});

describe("AGENTS.md composition", () => {
  it("react: pack fragment, then frontend overlay; Vite boot command", () => {
    viteReactTs();
    init();
    const md = agentsMd();
    expect(md).toContain("## React + TypeScript conventions");
    expect(md).toContain("## Frontend rules (React, HTML, CSS, accessibility)");
    expect(md.indexOf("React + TypeScript conventions")).toBeLessThan(md.indexOf("Frontend rules"));
    expect(md).not.toContain("Tailwind");
    expect(md).toContain("- Boot: `npm run dev`");
  });

  it("react + tailwind v4: only the v4 section", () => {
    viteReactTs({ devDeps: { tailwindcss: "^4", "@tailwindcss/vite": "^4" } });
    init();
    const md = agentsMd();
    expect(md).toContain("## Tailwind CSS conventions");
    expect(md).toContain("### Tailwind CSS v4");
    expect(md).not.toContain("### Tailwind CSS v3");
    expect(md.indexOf("Frontend rules")).toBeLessThan(md.indexOf("Tailwind CSS conventions"));
  });

  it("react + tailwind v3: only the v3 section", () => {
    viteReactTs({ devDeps: { tailwindcss: "^3.4.0" } });
    init();
    const md = agentsMd();
    expect(md).toContain("### Tailwind CSS v3");
    expect(md).not.toContain("### Tailwind CSS v4");
  });

  it("tailwind with an unknown version gets the neutral section only", () => {
    viteReactTs({ devDeps: { tailwindcss: "latest" } });
    init();
    const md = agentsMd();
    expect(md).toContain("## Tailwind CSS conventions");
    expect(md).not.toContain("### Tailwind CSS v3");
    expect(md).not.toContain("### Tailwind CSS v4");
  });

  it("next + tailwind: next fragment, frontend and tailwind overlays; next config is unchanged", () => {
    pkg({
      dependencies: { next: "^15", react: "^19", "react-dom": "^19" },
      devDependencies: { tailwindcss: "^4", "@tailwindcss/postcss": "^4" },
      scripts: { lint: "next lint" },
    });
    init();
    const md = agentsMd();
    expect(md).toContain("## Next.js / React conventions");
    expect(md).toContain("## Frontend rules (React, HTML, CSS, accessibility)");
    expect(md).toContain("### Tailwind CSS v4");
    const config = readHarness();
    expect(config.components.map((c: { name: string }) => c.name)).toEqual(["app", "pages", "ui", "lib"]);
    expect(config.protectedPaths).toContain("next.config.js");
  });

  it("node and rails get no overlays", () => {
    pkg({ dependencies: { express: "^4" } });
    init();
    expect(agentsMd()).not.toContain("Frontend rules");
    expect(agentsMd()).not.toContain("Tailwind");
  });

  it("--pack react forces the pack and still detects overlays", () => {
    pkg({ dependencies: { express: "^4" }, devDependencies: { tailwindcss: "^4" } });
    const result = init("react");
    expect(result.errors).toEqual([]);
    expect(result.overlays).toEqual({ names: ["frontend", "tailwind"], tailwindVersion: "4" });
    expect(existsSync(join(dir, ".pi", "harness.json"))).toBe(true);
  });

  it("--pack react works without a package.json", () => {
    expect(init("react").errors).toEqual([]);
    expect(readHarness().components[0].name).toBe("app");
  });

  it("--pack node on a react app writes no overlays", () => {
    viteReactTs({ devDeps: { tailwindcss: "^4" } });
    init("node");
    expect(agentsMd()).not.toContain("Frontend rules");
  });
});
