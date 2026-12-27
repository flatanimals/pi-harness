import { describe, it, expect, afterEach } from "vitest";
import {
  buildChildEnv,
  DEFAULT_PROVIDER_ENV_NAMES,
  isBaselineEnvName,
  ensureInSessionChildEnv,
  isEnvVarName,
  resolveChildEnvPolicy,
  setActivePiChildEnv,
  setActiveRunChildEnv,
  spawnChildEnv,
  spawnGitTargetEnv,
  spawnPiEnv,
  spawnPushEnv,
} from "./child-env.js";

describe("child env allowlist", () => {
  afterEach(() => {
    setActiveRunChildEnv(undefined);
    setActivePiChildEnv(undefined);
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
    expect(env.OPENAI_API_KEY).toBeUndefined();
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

  it("passes provider keys only when includeProviderKeys is true", () => {
    const source = { PATH: "/bin", OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "ant-test" };
    const tools = buildChildEnv({
      source,
      policy: { mode: "allowlist", allow: [] },
    });
    const pi = buildChildEnv({
      source,
      policy: { mode: "allowlist", allow: [] },
      includeProviderKeys: true,
    });
    expect(tools.OPENAI_API_KEY).toBeUndefined();
    expect(tools.ANTHROPIC_API_KEY).toBeUndefined();
    expect(pi.OPENAI_API_KEY).toBe("sk-test");
    expect(pi.ANTHROPIC_API_KEY).toBe("ant-test");
  });

  it("lets operators pass a provider key to tools via allow", () => {
    const env = buildChildEnv({
      source: { PATH: "/bin", OPENAI_API_KEY: "sk-allowed" },
      policy: { mode: "allowlist", allow: ["OPENAI_API_KEY"] },
    });
    expect(env.OPENAI_API_KEY).toBe("sk-allowed");
  });

  it("drops credentialed proxy URLs unless the name is explicitly allowed", () => {
    const dropped = buildChildEnv({
      source: {
        PATH: "/bin",
        HTTP_PROXY: "http://user:pass@proxy.example:8080",
        HTTPS_PROXY: "http://proxy.example:8080",
      },
      policy: { mode: "allowlist", allow: [] },
    });
    expect(dropped.HTTP_PROXY).toBeUndefined();
    expect(dropped.HTTPS_PROXY).toBe("http://proxy.example:8080");

    const allowed = buildChildEnv({
      source: { PATH: "/bin", HTTP_PROXY: "http://user:pass@proxy.example:8080" },
      policy: { mode: "allowlist", allow: ["HTTP_PROXY"] },
    });
    expect(allowed.HTTP_PROXY).toBe("http://user:pass@proxy.example:8080");
  });

  it("rejects prototype-polluting env names", () => {
    expect(isEnvVarName("__proto__")).toBe(false);
    expect(isEnvVarName("constructor")).toBe(false);
    expect(isEnvVarName("prototype")).toBe(false);
    const env = buildChildEnv({
      source: { PATH: "/bin" },
      policy: { mode: "allowlist", allow: ["__proto__", "constructor"] },
      overlay: { ["__proto__"]: "polluted", constructor: "nope", SAFE_OVERLAY: "ok" } as NodeJS.ProcessEnv,
    });
    expect(Object.prototype.hasOwnProperty.call(env, "__proto__")).toBe(false);
    expect(env.SAFE_OVERLAY).toBe("ok");
    expect(({} as { polluted?: string }).polluted).toBeUndefined();
  });

  it("adds SSH_AUTH_SOCK only on the push env helper", () => {
    setActiveRunChildEnv({ PATH: "/scrubbed" });
    expect(spawnChildEnv().SSH_AUTH_SOCK).toBeUndefined();
    expect(spawnPushEnv({ SSH_AUTH_SOCK: "/tmp/ssh.sock" }).SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
    expect(spawnChildEnv().SSH_AUTH_SOCK).toBeUndefined();
  });

  it("overlays GIT_DIR on the scrubbed env", () => {
    setActiveRunChildEnv({ PATH: "/scrubbed", HOME: "/home/agent" });
    const env = spawnGitTargetEnv({ gitDir: "/repo/.git", workTree: "/repo" });
    expect(env.PATH).toBe("/scrubbed");
    expect(env.GIT_DIR).toBe("/repo/.git");
    expect(env.GIT_WORK_TREE).toBe("/repo");
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("exposes a Pi env distinct from the tool env during a run", () => {
    setActiveRunChildEnv({ PATH: "/tools" });
    setActivePiChildEnv({ PATH: "/pi", OPENAI_API_KEY: "sk-pi" });
    expect(spawnChildEnv().OPENAI_API_KEY).toBeUndefined();
    expect(spawnChildEnv({ includeProviderKeys: false }).OPENAI_API_KEY).toBeUndefined();
    expect(spawnPiEnv().OPENAI_API_KEY).toBe("sk-pi");
  });

  it("rebuilds the in-session tool env from stamped policy and strips provider keys", () => {
    ensureInSessionChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      OPENAI_API_KEY: "sk-in-session",
      PI_HARNESS_CONTAINED: "1",
      PI_HARNESS_ENV_MODE: "allowlist",
      PI_HARNESS_ENV_ALLOW: "[]",
    });
    expect(spawnChildEnv().OPENAI_API_KEY).toBeUndefined();
    expect(spawnChildEnv().PATH).toBe("/usr/bin");
    expect(spawnPiEnv().OPENAI_API_KEY).toBe("sk-in-session");
  });
});
