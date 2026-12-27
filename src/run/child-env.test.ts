import { describe, it, expect, afterEach } from "vitest";
import {
  buildChildEnv,
  DEFAULT_PROVIDER_ENV_NAMES,
  isBaselineEnvName,
  resolveChildEnvPolicy,
  setActiveRunChildEnv,
  spawnChildEnv,
} from "./child-env.js";

describe("child env allowlist", () => {
  afterEach(() => {
    setActiveRunChildEnv(undefined);
  });

  it("passes baseline system vars and drops host secrets by default", () => {
    const env = buildChildEnv({
      source: {
        PATH: "/usr/bin",
        HOME: "/home/agent",
        USER: "agent",
        LANG: "C",
        LC_ALL: "C.UTF-8",
        XDG_RUNTIME_DIR: "/tmp/runtime",
        TERM: "xterm",
        GITHUB_TOKEN: "gh-secret",
        GH_TOKEN: "gh-secret-2",
        NPM_TOKEN: "npm-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        AWS_ACCESS_KEY_ID: "aws-id",
        DATABASE_URL: "postgres://secret",
        GIT_ASKPASS: "/tmp/askpass",
        PRIVATE_TOKEN: "nope",
        OPENAI_API_KEY: "sk-test",
      },
      policy: { mode: "allowlist", allow: [] },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/agent");
    expect(env.LC_ALL).toBe("C.UTF-8");
    expect(env.XDG_RUNTIME_DIR).toBe("/tmp/runtime");
    expect(env.OPENAI_API_KEY).toBe("sk-test");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.NPM_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.PRIVATE_TOKEN).toBeUndefined();
  });

  it("expands the allowlist with explicit names", () => {
    const env = buildChildEnv({
      source: {
        PATH: "/bin",
        DATABASE_URL: "postgres://ok",
        GITHUB_TOKEN: "still-blocked",
      },
      policy: { mode: "allowlist", allow: ["DATABASE_URL"] },
    });
    expect(env.DATABASE_URL).toBe("postgres://ok");
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("copies the host environment in inherit mode", () => {
    const env = buildChildEnv({
      source: { PATH: "/bin", GITHUB_TOKEN: "visible" },
      policy: { mode: "inherit", allow: [] },
    });
    expect(env.GITHUB_TOKEN).toBe("visible");
  });

  it("applies launcher overlay after filtering", () => {
    const env = buildChildEnv({
      source: { PATH: "/bin", GITHUB_TOKEN: "secret" },
      policy: { mode: "allowlist", allow: [] },
      overlay: { PI_HARNESS_CONTAINED: "1", PI_HARNESS_RUN_ID: "abc" },
    });
    expect(env.PI_HARNESS_CONTAINED).toBe("1");
    expect(env.PI_HARNESS_RUN_ID).toBe("abc");
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("treats LC_* and XDG_* as baseline prefixes", () => {
    expect(isBaselineEnvName("LC_CTYPE")).toBe(true);
    expect(isBaselineEnvName("XDG_CONFIG_HOME")).toBe(true);
    expect(isBaselineEnvName("AWS_REGION")).toBe(false);
    expect(DEFAULT_PROVIDER_ENV_NAMES).toContain("ANTHROPIC_API_KEY");
  });

  it("merges CLI allow names onto the config policy", () => {
    expect(
      resolveChildEnvPolicy({ mode: "allowlist", allow: ["FOO"] }, { allow: ["BAR", "FOO"] })
    ).toEqual({ mode: "allowlist", allow: ["FOO", "BAR"] });
    expect(resolveChildEnvPolicy({ mode: "allowlist", allow: [] }, { mode: "inherit" }).mode).toBe(
      "inherit"
    );
  });

  it("exposes the active run env to spawn sites", () => {
    setActiveRunChildEnv({ PATH: "/scrubbed" });
    expect(spawnChildEnv()).toEqual({ PATH: "/scrubbed" });
    setActiveRunChildEnv(undefined);
    expect(spawnChildEnv()).toBe(process.env);
  });
});
