/**
 * The config extensions should act on: harness.json as loaded for the
 * session cwd, with the trust policy applied when Pi reports the project
 * as untrusted (see config/trust.ts).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getConfig, getDefaultConfig } from "../config/loader.js";
import { restrictUntrustedConfig, type TrustPolicyResult } from "../config/trust.js";
import type { HarnessConfigWithDefaults } from "../config/types.js";

type ConfigContext = Pick<ExtensionContext, "cwd" | "hasUI" | "ui" | "isProjectTrusted">;

/** Restricted variants keyed by the loaded config object (getConfig caches until the file changes). */
const restricted = new WeakMap<HarnessConfigWithDefaults, TrustPolicyResult>();
/** Warnings already shown, so each distinct set of ignored settings is reported once per project. */
const warned = new Set<string>();

export function getEffectiveConfig(ctx: ConfigContext): HarnessConfigWithDefaults {
  const config = getConfig(ctx.cwd);
  if (ctx.isProjectTrusted()) return config;

  let result = restricted.get(config);
  if (!result) {
    result = restrictUntrustedConfig(config, getDefaultConfig());
    restricted.set(config, result);
  }

  if (result.ignored.length > 0) {
    const key = `${ctx.cwd}\0${result.ignored.join(",")}`;
    if (!warned.has(key)) {
      warned.add(key);
      const message =
        `pi-harness: this project is not trusted, so harness.json settings that would weaken the gates were ignored: ` +
        `${result.ignored.join(", ")}. Trust the project to apply them.`;
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(`[${message}]`);
    }
  }

  return result.config;
}

/** Forget which warnings were shown (tests only). */
export function resetTrustWarnings(): void {
  warned.clear();
}
