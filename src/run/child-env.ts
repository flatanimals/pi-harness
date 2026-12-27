/**
 * Fail-closed child-process environment for `pi-harness run`.
 *
 * Default policy is an allowlist: a small POSIX/Node/git/terminal baseline
 * and explicit `containment.env.allow` names. LLM provider API keys are
 * copied only into the Pi session environment. Host credentials such as
 * `AWS_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, and `GIT_*` auth tokens
 * are never passed unless a trusted operator lists them.
 *
 * `HOME` stays in the baseline so Pi can read `~/.pi/`. Env scrubbing does
 * not isolate filesystem reads under `HOME`.
 */

import type { ChildEnvConfig, ChildEnvMode } from "../config/types.js";

export const DEFAULT_CHILD_ENV_POLICY: Required<ChildEnvConfig> = {
  mode: "allowlist",
  allow: [],
};

/** Exact host names always copied in allowlist mode. */
export const BASELINE_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLORTERM",
  "PI_CODING_AGENT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "PATHEXT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

/**
 * Model-provider keys passed only to the Pi subprocess / pi-runner sessions.
 * Checks, eval command graders, git, and secret-scan children do not receive
 * these unless listed in `containment.env.allow` or `--allow-env`.
 */
export const DEFAULT_PROVIDER_ENV_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "DEEPSEEK_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_VERSION",
  "COHERE_API_KEY",
] as const;

const BASELINE_PREFIXES = ["LC_", "XDG_"] as const;
const BASELINE_SET = new Set<string>(BASELINE_ENV_NAMES);
const PROVIDER_SET = new Set<string>(DEFAULT_PROVIDER_ENV_NAMES);
const PROXY_ENV_NAMES = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]);
const UNSAFE_ENV_NAMES = new Set(["__proto__", "constructor", "prototype"]);

let activeRunChildEnv: NodeJS.ProcessEnv | undefined;
let activePiChildEnv: NodeJS.ProcessEnv | undefined;

export function isBaselineEnvName(name: string, includeProviderKeys = false): boolean {
  if (BASELINE_SET.has(name)) return true;
  if (includeProviderKeys && PROVIDER_SET.has(name)) return true;
  return BASELINE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isEnvVarName(name: string): boolean {
  if (UNSAFE_ENV_NAMES.has(name)) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

export function proxyUrlHasUserinfo(value: string): boolean {
  const candidate = value.includes("://") ? value : `http://${value}`;
  try {
    const url = new URL(candidate);
    return url.username.length > 0 || url.password.length > 0;
  } catch {
    return /\/\/[^/\s]*@/.test(value) || /^[^/\s:]+:[^/\s@]+@/.test(value);
  }
}

export function resolveChildEnvPolicy(
  configPolicy: { mode: ChildEnvMode; allow: string[] },
  cli?: { mode?: ChildEnvMode; allow?: string[] }
): { mode: ChildEnvMode; allow: string[] } {
  const allow = [...new Set([...(configPolicy.allow ?? []), ...(cli?.allow ?? [])])].filter(isEnvVarName);
  return {
    mode: cli?.mode ?? configPolicy.mode,
    allow,
  };
}

export interface BuildChildEnvOptions {
  source: NodeJS.ProcessEnv;
  policy: { mode: ChildEnvMode; allow: string[] };
  /** Launcher stamps and test overlays. Applied after allowlist filtering. */
  overlay?: NodeJS.ProcessEnv;
  /** When true, copy default LLM provider keys. Pi sessions only. */
  includeProviderKeys?: boolean;
}

function assignEnv(out: NodeJS.ProcessEnv, key: string, value: string): void {
  if (UNSAFE_ENV_NAMES.has(key)) return;
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function allowProxyValue(name: string, value: string, allow: Set<string>): boolean {
  if (!PROXY_ENV_NAMES.has(name)) return true;
  if (!proxyUrlHasUserinfo(value)) return true;
  return allow.has(name);
}

/** Build the environment object passed to child processes. */
export function buildChildEnv(options: BuildChildEnvOptions): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const allow = new Set(options.policy.allow.filter(isEnvVarName));
  const includeProviderKeys = options.includeProviderKeys === true;

  if (options.policy.mode === "inherit") {
    for (const [key, value] of Object.entries(options.source)) {
      if (value === undefined) continue;
      assignEnv(out, key, value);
    }
  } else {
    for (const [key, value] of Object.entries(options.source)) {
      if (value === undefined) continue;
      if (!isEnvVarName(key) && !BASELINE_SET.has(key)) continue;
      const permitted = isBaselineEnvName(key, includeProviderKeys) || allow.has(key);
      if (!permitted) continue;
      if (!allowProxyValue(key, value, allow)) continue;
      assignEnv(out, key, value);
    }
  }
  if (options.overlay) {
    for (const [key, value] of Object.entries(options.overlay)) {
      if (UNSAFE_ENV_NAMES.has(key)) continue;
      if (value === undefined) delete out[key];
      else assignEnv(out, key, value);
    }
  }
  return out;
}

/** Install the run-scoped child environments used by launcher spawn sites. */
export function setActiveRunChildEnv(env: NodeJS.ProcessEnv | undefined): void {
  activeRunChildEnv = env;
}

export function setActivePiChildEnv(env: NodeJS.ProcessEnv | undefined): void {
  activePiChildEnv = env;
}

export function getActiveRunChildEnv(): NodeJS.ProcessEnv | undefined {
  return activeRunChildEnv;
}

function parseStampedAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((name): name is string => typeof name === "string" && isEnvVarName(name));
  } catch {
    return [];
  }
}

function harnessOverlay(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const overlay: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith("PI_HARNESS_")) assignEnv(overlay, key, value);
  }
  return overlay;
}

/**
 * Inside a spawned Pi process the launcher module state is gone. Rebuild the
 * tool env from the stamped policy so provider keys stay in the Pi session.
 */
export function ensureInSessionChildEnv(source: NodeJS.ProcessEnv = process.env): void {
  if (activeRunChildEnv) return;
  if (source.PI_HARNESS_CONTAINED !== "1") return;
  const mode = source.PI_HARNESS_ENV_MODE === "inherit" ? "inherit" : "allowlist";
  const policy = { mode, allow: parseStampedAllowlist(source.PI_HARNESS_ENV_ALLOW) } as const;
  activeRunChildEnv = buildChildEnv({
    source,
    policy,
    includeProviderKeys: false,
    overlay: harnessOverlay(source),
  });
  activePiChildEnv = buildChildEnv({
    source,
    policy,
    includeProviderKeys: true,
    overlay: harnessOverlay(source),
  });
}

/**
 * Environment for checks, eval graders, git, and secret-scan children.
 * Outside `pi-harness run` this is `process.env`.
 * `includeProviderKeys` defaults to false; reference tests pass it explicitly.
 */
export function spawnChildEnv(options?: { includeProviderKeys?: boolean }): NodeJS.ProcessEnv {
  ensureInSessionChildEnv();
  if (options?.includeProviderKeys === true) {
    return activePiChildEnv ?? activeRunChildEnv ?? process.env;
  }
  return activeRunChildEnv ?? process.env;
}

/** Environment for the Pi subprocess. Includes provider keys when a run is active. */
export function spawnPiEnv(): NodeJS.ProcessEnv {
  return activePiChildEnv ?? spawnChildEnv();
}

/**
 * Env for the launcher's explicit `--push-branch` git push.
 * Adds `SSH_AUTH_SOCK` from the host when present; never used for other children.
 */
export function spawnPushEnv(hostEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...spawnChildEnv() };
  const sock = hostEnv.SSH_AUTH_SOCK;
  if (sock) assignEnv(env, "SSH_AUTH_SOCK", sock);
  return env;
}

/** Overlay `GIT_DIR` / `GIT_WORK_TREE` onto the scrubbed child env. */
export function spawnGitTargetEnv(overrides: { gitDir?: string; workTree?: string }): NodeJS.ProcessEnv {
  const env = { ...spawnChildEnv() };
  if (overrides.gitDir) assignEnv(env, "GIT_DIR", overrides.gitDir);
  if (overrides.workTree) assignEnv(env, "GIT_WORK_TREE", overrides.workTree);
  return env;
}
