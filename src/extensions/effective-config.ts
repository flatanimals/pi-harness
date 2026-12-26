/**
 * The config extensions should act on: harness.json as loaded for the
 * session cwd, with the trust policy applied when Pi reports the project
 * as untrusted (see config/trust.ts).
 *
 * The effective config is snapshotted per cwd for the duration of a run.
 * `session_start` takes a fresh snapshot; if that event has not fired yet,
 * the first `getEffectiveConfig` call does. Later on-disk edits to
 * harness.json do not change gates until the next session or a cache reset.
 */

import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getConfig, getDefaultConfig, onConfigCacheCleared } from "../config/loader.js";
import { restrictUntrustedConfig, type TrustPolicyResult } from "../config/trust.js";
import type { HarnessConfigWithDefaults } from "../config/types.js";

type ConfigContext = Pick<ExtensionContext, "cwd" | "hasUI" | "ui" | "isProjectTrusted">;

interface ConfigSnapshot {
  trusted: boolean;
  config: HarnessConfigWithDefaults;
}

/** Frozen effective configs keyed by resolved cwd. */
const snapshots = new Map<string, ConfigSnapshot>();
/** Warnings already shown, so each distinct set of ignored settings is reported once per project. */
const warned = new Set<string>();

onConfigCacheCleared(() => {
  snapshots.clear();
});

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const child of Object.values(value as object)) {
    deepFreeze(child);
  }
  return value;
}

function loadEffectiveConfig(ctx: ConfigContext): HarnessConfigWithDefaults {
  const config = getConfig(ctx.cwd);
  if (ctx.isProjectTrusted()) return structuredClone(config);

  const result: TrustPolicyResult = restrictUntrustedConfig(config, getDefaultConfig());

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

/**
 * Load, isolate, and freeze the effective config for `ctx.cwd`.
 * Called on `session_start` and on the first gate read of a run.
 */
export function snapshotEffectiveConfig(ctx: ConfigContext): HarnessConfigWithDefaults {
  const frozen = deepFreeze(loadEffectiveConfig(ctx));
  snapshots.set(resolve(ctx.cwd), { trusted: ctx.isProjectTrusted(), config: frozen });
  return frozen;
}

export function getEffectiveConfig(ctx: ConfigContext): HarnessConfigWithDefaults {
  const key = resolve(ctx.cwd);
  const existing = snapshots.get(key);
  if (existing && existing.trusted === ctx.isProjectTrusted()) {
    return existing.config;
  }
  return snapshotEffectiveConfig(ctx);
}

/** Take a fresh snapshot when a Pi session starts (startup, reload, new, resume, fork). */
export function registerEffectiveConfigSnapshot(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    snapshotEffectiveConfig(ctx);
  });
}

/** Drop frozen session snapshots (tests only; also invoked by `clearConfigCache`). */
export function resetEffectiveConfig(): void {
  snapshots.clear();
}

/** Forget which warnings were shown (tests only). */
export function resetTrustWarnings(): void {
  warned.clear();
}
