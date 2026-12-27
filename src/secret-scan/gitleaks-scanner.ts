/**
 * gitleaks-backed scanner. Uses JSON report and maps to redacted findings.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ScanOptions, Scanner, SecretFinding } from "./types.js";
import { fingerprintFinding } from "./redact.js";
import { matchGlob } from "../utils/component-matcher.js";
import { spawnChildEnv } from "../run/child-env.js";

interface GitleaksFinding {
  RuleID?: string;
  File?: string;
  StartLine?: number;
}

export function detectGitleaks(): boolean {
  try {
    const result = spawnSync("gitleaks", ["version"], {
      encoding: "utf-8",
      timeout: 5000,
      env: spawnChildEnv(),
    });
    return result.error === undefined && (result.status === 0 || result.status === 1);
  } catch {
    return false;
  }
}

function firstLine(text: string | null | undefined): string | undefined {
  return text?.split(/\r?\n/).find((l) => l.trim());
}

function filterFindings(findings: SecretFinding[], options?: ScanOptions): SecretFinding[] {
  const paths = options?.allowlist?.paths ?? [];
  const rules = new Set(options?.allowlist?.rules ?? []);
  const fingerprints = new Set(options?.allowlist?.fingerprints ?? []);

  return findings.filter((f) => {
    const normalized = f.file.replace(/^\.\//, "");
    for (const pattern of paths) {
      if (matchGlob(normalized, pattern) || normalized === pattern) return false;
      const base = normalized.split("/").pop() ?? normalized;
      if (base === pattern || matchGlob(base, pattern)) return false;
    }
    if (rules.has(f.ruleId)) return false;
    if (fingerprints.has(fingerprintFinding(f.file, f.line, f.ruleId))) return false;
    if (fingerprints.has(`${f.ruleId}:${f.file}`)) return false;
    return true;
  });
}

function parseReport(raw: string): SecretFinding[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [];
  return (items as GitleaksFinding[]).map((item) => ({
    file: item.File ?? "unknown",
    line: item.StartLine ?? 1,
    ruleId: item.RuleID ?? "gitleaks",
  }));
}

function extractAddedContent(diff: string): Record<string, string> {
  const files: Record<string, string[]> = {};
  let current = "unknown";
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).trim();
      if (path !== "/dev/null") {
        current = path.startsWith("b/") ? path.slice(2) : path;
        files[current] ??= [];
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      (files[current] ??= []).push(line.slice(1));
    }
  }
  const out: Record<string, string> = {};
  for (const [f, lines] of Object.entries(files)) {
    out[f] = lines.join("\n");
  }
  return out;
}

export class GitleaksScanner implements Scanner {
  readonly name = "gitleaks" as const;

  async scanContent(path: string, content: string, options?: ScanOptions): Promise<SecretFinding[]> {
    const dir = mkdtempSync(join(tmpdir(), "pi-harness-gitleaks-"));
    try {
      const baseName = path.includes("/") ? path.split("/").pop()! : path;
      const filePath = join(dir, baseName || "content.txt");
      writeFileSync(filePath, content);
      const reportPath = join(dir, "report.json");
      // `gitleaks dir` never reads git history, so it needs no --no-git
      // (that flag is rejected by gitleaks 8.19+, which made the scan silently
      // find nothing).
      const result = spawnSync(
        "gitleaks",
        ["dir", dir, "-f", "json", "-r", reportPath, "--no-banner"],
        { encoding: "utf-8", timeout: 60_000, maxBuffer: 10 * 1024 * 1024, env: spawnChildEnv() }
      );
      // gitleaks exits 0 (clean) or 1 (leaks found). Anything else means the
      // scan did not run, which must not be read as "no secrets".
      if (result.error || (result.status !== 0 && result.status !== 1)) {
        const detail = result.error?.message ?? firstLine(result.stderr) ?? `exit ${result.status}`;
        throw new Error(`gitleaks failed: ${detail}`);
      }
      const findings = existsSync(reportPath)
        ? parseReport(readFileSync(reportPath, "utf-8"))
        : [];
      return filterFindings(
        findings.map((f) => ({ ...f, file: path })),
        options
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async scanDiff(diff: string, options?: ScanOptions): Promise<SecretFinding[]> {
    const dir = mkdtempSync(join(tmpdir(), "pi-harness-gitleaks-"));
    try {
      const reportPath = join(dir, "report.json");
      const result = spawnSync(
        "gitleaks",
        ["stdin", "-f", "json", "-r", reportPath, "--no-banner"],
        {
          encoding: "utf-8",
          input: diff,
          timeout: 60_000,
          maxBuffer: 10 * 1024 * 1024,
          env: spawnChildEnv(),
        }
      );

      let parsed: SecretFinding[] = [];
      if (existsSync(reportPath)) {
        parsed = parseReport(readFileSync(reportPath, "utf-8"));
      } else if (result.stdout) {
        parsed = parseReport(result.stdout);
      }

      // If stdin mode is unsupported, fall back to scanning extracted added lines
      if (parsed.length === 0 && result.status !== 0 && result.status !== 1) {
        const added = extractAddedContent(diff);
        for (const [file, content] of Object.entries(added)) {
          parsed.push(...(await this.scanContent(file, content, options)));
        }
        return filterFindings(parsed, options);
      }

      return filterFindings(parsed, options);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
