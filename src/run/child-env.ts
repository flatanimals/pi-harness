/**
 * Fail-closed child-process environment for `pi-harness run`.
 *
 * Default policy is an allowlist: a small POSIX/Node/git/terminal baseline,
 * documented LLM provider keys Pi needs to call models, and explicit
 * `containment.env.allow` names. Host credentials such as `AWS_*`,
 * `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, and `GIT_*` auth tokens are never
 * passed unless a trusted operator lists them.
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
 * Model-provider keys passed by default so headless `pi` can call hosted
 * models. Cloud/host credentials (`AWS_*`, forge tokens, npm tokens) stay off
 * this list and must be added through `containment.env.allow` or `--allow-env`.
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

const BASELINE_SET = new Set<string>([...BASELINE_ENV_NAMES, ...DEFAULT_PROVIDER_ENV_NAMES]);

let activeRunChildEnv: NodeJS.ProcessEnv | undefined;

export function isBaselineEnvName(name: string): boolean {
  if (BASELINE_SET.has(name)) return true;
  return BASELINE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function isEnvVarName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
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
}

/** Build the environment object passed to child processes. */
export function buildChildEnv(options: BuildChildEnvOptions): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  if (options.policy.mode === "inherit") {
    for (const [key, value] of Object.entries(options.source)) {
      if (value !== undefined) out[key] = value;
    }
  } else {
    const allow = new Set(options.policy.allow.filter(isEnvVarName));
    for (const [key, value] of Object.entries(options.source)) {
      if (value === undefined) continue;
      if (isBaselineEnvName(key) || allow.has(key)) out[key] = value;
    }
  }
  if (options.overlay) {
    for (const [key, value] of Object.entries(options.overlay)) {
      if (value === undefined) delete out[key];
      else out[key] = value;
    }
  }
  return out;
}

/** Install the run-scoped child environment used by launcher spawn sites. */
export function setActiveRunChildEnv(env: NodeJS.ProcessEnv | undefined): void {
  activeRunChildEnv = env;
}

export function getActiveRunChildEnv(): NodeJS.ProcessEnv | undefined {
  return activeRunChildEnv;
}

/**
 * Environment for `spawn` / `spawnSync` during a contained run.
 * Outside `pi-harness run` this is `process.env`.
 */
export function spawnChildEnv(): NodeJS.ProcessEnv {
  return activeRunChildEnv ?? process.env;
}
