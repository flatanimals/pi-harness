import { describe, it, expect } from "vitest";
import {
  matchFilesToComponents,
  fileMatchesComponent,
  matchGlob,
  getComponentsForFiles,
  getComponentsWithChecks,
} from "./component-matcher.js";
import type { HarnessConfigWithDefaults, Component } from "../config/types.js";

const makeConfig = (components: Component[]): HarnessConfigWithDefaults => ({
  components,
  protectedPaths: [],
  planDir: "docs/plans",
  approval: { mode: "required", exemptPaths: [] },
  checks: { maxRetries: 2, defaultTimeout: 300000, runOn: "settle", strict: false },
  runLog: { enabled: true, dir: ".pi/runs" },
  secretScan: {
    enabled: true,
    scanner: "auto",
    allowlist: { paths: [], rules: [], fingerprints: [] },
    blockOn: ["commit", "push", "write"],
  },
  usage: {
    enabled: true,
    jsonl: true,
    summary: true,
    otel: { enabled: false, endpoint: "" },
    prometheusTextfile: "",
    extraToolLabels: [],
  },
  refGuard: { enabled: true },
  containment: {
    protectedRefs: ["main", "master", "release/*"],
    allowedCommands: [],
    blockMerge: true,
    blockPublish: true,
    env: { mode: "allowlist", allow: [] },
  },
  budget: {},
  handoff: { requireChecks: true, requireEval: false, evalCaseIds: [], evalTags: [], pushBranch: false },
});

describe("matchGlob", () => {
  describe("exact matches", () => {
    it("matches exact file path", () => {
      expect(matchGlob("src/index.ts", "src/index.ts")).toBe(true);
    });

    it("does not match different paths", () => {
      expect(matchGlob("src/index.ts", "src/other.ts")).toBe(false);
    });
  });

  describe("directory prefix", () => {
    it("matches files in directory (trailing slash)", () => {
      expect(matchGlob("api/models/user.rb", "api/")).toBe(true);
    });

    it("matches files in nested directory", () => {
      expect(matchGlob("api/models/user.rb", "api/models/")).toBe(true);
    });

    it("does not match files outside directory", () => {
      expect(matchGlob("ui/components/Button.tsx", "api/")).toBe(false);
    });
  });

  describe("single star (*)", () => {
    it("matches any file in directory", () => {
      expect(matchGlob("src/index.ts", "src/*.ts")).toBe(true);
      expect(matchGlob("src/utils.ts", "src/*.ts")).toBe(true);
    });

    it("does not match nested files", () => {
      expect(matchGlob("src/lib/utils.ts", "src/*.ts")).toBe(false);
    });

    it("matches any extension", () => {
      expect(matchGlob("index.ts", "index.*")).toBe(true);
      expect(matchGlob("index.js", "index.*")).toBe(true);
    });
  });

  describe("double star (**)", () => {
    it("matches any depth", () => {
      expect(matchGlob("src/index.ts", "src/**")).toBe(true);
      expect(matchGlob("src/lib/utils.ts", "src/**")).toBe(true);
      expect(matchGlob("src/a/b/c/d.ts", "src/**")).toBe(true);
    });

    it("matches with extension filter", () => {
      expect(matchGlob("src/lib/utils.ts", "src/**/*.ts")).toBe(true);
      expect(matchGlob("src/lib/utils.js", "src/**/*.ts")).toBe(false);
    });

    it("matches at start", () => {
      expect(matchGlob("any/path/file.ts", "**/*.ts")).toBe(true);
      expect(matchGlob("file.ts", "**/*.ts")).toBe(true);
    });
  });

  describe("normalized paths", () => {
    it("handles ./ prefix", () => {
      expect(matchGlob("./src/index.ts", "src/**")).toBe(true);
      expect(matchGlob("src/index.ts", "./src/**")).toBe(true);
    });
  });
});

describe("fileMatchesComponent", () => {
  it("matches if any path pattern matches", () => {
    const component: Component = {
      name: "frontend",
      paths: ["ui/**", "components/**"],
    };
    expect(fileMatchesComponent("ui/Button.tsx", component)).toBe(true);
    expect(fileMatchesComponent("components/Card.tsx", component)).toBe(true);
    expect(fileMatchesComponent("api/models/user.rb", component)).toBe(false);
  });
});

describe("matchFilesToComponents", () => {
  it("maps files to matching components", () => {
    const config = makeConfig([
      { name: "api", paths: ["api/**"] },
      { name: "ui", paths: ["ui/**"] },
    ]);

    const result = matchFilesToComponents(
      ["api/models/user.rb", "api/controllers/users_controller.rb", "ui/Button.tsx"],
      config
    );

    expect(result).toHaveLength(2);

    const apiMatch = result.find((m) => m.component.name === "api");
    expect(apiMatch?.matchedFiles).toEqual([
      "api/models/user.rb",
      "api/controllers/users_controller.rb",
    ]);

    const uiMatch = result.find((m) => m.component.name === "ui");
    expect(uiMatch?.matchedFiles).toEqual(["ui/Button.tsx"]);
  });

  it("file can match multiple components", () => {
    const config = makeConfig([
      { name: "all-ts", paths: ["**/*.ts"] },
      { name: "src", paths: ["src/**"] },
    ]);

    const result = matchFilesToComponents(["src/index.ts"], config);
    expect(result).toHaveLength(2);
  });

  it("returns empty array when no matches", () => {
    const config = makeConfig([{ name: "api", paths: ["api/**"] }]);
    const result = matchFilesToComponents(["docs/readme.md"], config);
    expect(result).toHaveLength(0);
  });
});

describe("getComponentsForFiles", () => {
  it("returns unique components for files", () => {
    const config = makeConfig([
      { name: "api", paths: ["api/**"] },
      { name: "ui", paths: ["ui/**"] },
    ]);

    const components = getComponentsForFiles(
      ["api/a.rb", "api/b.rb", "ui/c.tsx"],
      config
    );

    expect(components).toHaveLength(2);
    expect(components.map((c) => c.name)).toContain("api");
    expect(components.map((c) => c.name)).toContain("ui");
  });
});

describe("getComponentsWithChecks", () => {
  it("filters to components with at least one check", () => {
    const config = makeConfig([
      {
        name: "api",
        paths: ["api/**"],
        test: { command: "npm test" },
      },
      {
        name: "docs",
        paths: ["docs/**"],
        // no checks
      },
      {
        name: "ui",
        paths: ["ui/**"],
        lint: { command: "npm run lint" },
      },
    ]);

    const components = getComponentsWithChecks(
      ["api/a.rb", "docs/readme.md", "ui/c.tsx"],
      config
    );

    expect(components).toHaveLength(2);
    expect(components.map((c) => c.name)).toContain("api");
    expect(components.map((c) => c.name)).toContain("ui");
    expect(components.map((c) => c.name)).not.toContain("docs");
  });

  it("returns empty when no components have checks", () => {
    const config = makeConfig([
      { name: "docs", paths: ["docs/**"] },
    ]);

    const components = getComponentsWithChecks(["docs/readme.md"], config);
    expect(components).toHaveLength(0);
  });

  it("treats components[].eval as a check", () => {
    const config = makeConfig([
      { name: "api", paths: ["api/**"], eval: { command: "npm run eval" } },
      { name: "docs", paths: ["docs/**"] },
    ]);

    const components = getComponentsWithChecks(["api/a.ts", "docs/readme.md"], config);
    expect(components.map((c) => c.name)).toEqual(["api"]);
  });
});
