/**
 * Built-in secret scanner fallback when gitleaks is unavailable.
 * Reports file/line/ruleId only — never the matched value.
 */

import { createHash } from "node:crypto";
import type { ScanOptions, Scanner, SecretFinding } from "./types.js";
import { fingerprintFinding } from "./redact.js";
import { matchGlob } from "../utils/component-matcher.js";

interface Rule {
  id: string;
  /** Match against a single line of content (or a +diff line). */
  test: (line: string) => boolean;
}

function entropy(s: string): number {
  if (!s) return 0;
  const freq = new Map<string, number>();
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const RULES: Rule[] = [
  {
    id: "aws-access-key",
    test: (line) => /\bAKIA[0-9A-Z]{16}\b/.test(line),
  },
  {
    id: "github-token",
    test: (line) =>
      /\b(ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9]{36}\b/.test(line) ||
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/.test(line),
  },
  {
    id: "slack-token",
    test: (line) => /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/.test(line),
  },
  {
    id: "stripe-key",
    test: (line) => /\b(sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9]{20,}\b/.test(line),
  },
  {
    id: "openai-key",
    test: (line) =>
      /\bsk-proj-[A-Za-z0-9_-]{20,}\b/.test(line) ||
      (/\bsk-[A-Za-z0-9]{20,}\b/.test(line) && !/\bsk-ant-/.test(line)),
  },
  {
    id: "anthropic-key",
    test: (line) => /\bsk-ant-[A-Za-z0-9_-]{20,}\b/.test(line),
  },
  {
    id: "private-key-block",
    test: (line) => /-----BEGIN[^-]*PRIVATE KEY-----/.test(line),
  },
  {
    id: "generic-api-key",
    test: (line) => {
      const m = line.match(
        /\b([A-Za-z][A-Za-z0-9_]*(?:_KEY|_SECRET|_TOKEN|PASSWORD|PASSWD))\s*[=:]\s*["']?([^\s"'\\]{16,})["']?/i
      );
      if (!m) return false;
      const value = m[2] ?? "";
      // Skip placeholders / obvious non-secrets
      if (/^(true|false|null|undefined|changeme|xxx+|your[_-]?|\{\{|\$\{)/i.test(value)) return false;
      if (/^[a-z]+(-[a-z]+)*$/i.test(value) && value.length < 24) return false;
      return entropy(value) >= 3.5 || /[A-Za-z0-9+\/=_-]{24,}/.test(value);
    },
  },
];

function isPathAllowlisted(file: string, paths: string[]): boolean {
  const normalized = file.replace(/^\.\//, "");
  for (const pattern of paths) {
    if (matchGlob(normalized, pattern) || normalized === pattern || normalized.endsWith("/" + pattern)) {
      return true;
    }
    // basename allowlist (e.g. credentials.yml.enc)
    const base = normalized.split("/").pop() ?? normalized;
    if (base === pattern || matchGlob(base, pattern)) {
      return true;
    }
  }
  return false;
}

const ENV_TEMPLATE_NAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

/** True for .env / .env.* paths that should never be committed (templates excepted). */
export function isEnvFile(file: string): boolean {
  const base = file.replace(/^\.\//, "").split("/").pop() ?? file;
  if (ENV_TEMPLATE_NAMES.has(base)) return false;
  return base === ".env" || base.startsWith(".env.");
}

function isMasterKeyFile(file: string): boolean {
  const normalized = file.replace(/^\.\//, "");
  return (
    normalized === "config/master.key" ||
    normalized.endsWith("/master.key") ||
    normalized.endsWith("master.key")
  );
}

function filterFindings(findings: SecretFinding[], options?: ScanOptions): SecretFinding[] {
  const paths = options?.allowlist?.paths ?? [];
  const rules = new Set(options?.allowlist?.rules ?? []);
  const fingerprints = new Set(options?.allowlist?.fingerprints ?? []);

  return findings.filter((f) => {
    if (isPathAllowlisted(f.file, paths)) return false;
    if (rules.has(f.ruleId)) return false;
    if (fingerprints.has(fingerprintFinding(f.file, f.line, f.ruleId))) return false;
    // Also allow fingerprint without line for broader allowlists
    if (fingerprints.has(`${f.ruleId}:${f.file}`)) return false;
    return true;
  });
}

function scanLines(file: string, lines: string[]): SecretFinding[] {
  const findings: SecretFinding[] = [];

  if (isMasterKeyFile(file)) {
    findings.push({ file, line: 1, ruleId: "rails-master-key-file" });
  }

  if (isEnvFile(file)) {
    findings.push({ file, line: 1, ruleId: "dotenv-file" });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const rule of RULES) {
      if (rule.test(line)) {
        findings.push({ file, line: i + 1, ruleId: rule.id });
      }
    }
  }

  return findings;
}

export class BuiltinScanner implements Scanner {
  readonly name = "builtin" as const;

  async scanContent(path: string, content: string, options?: ScanOptions): Promise<SecretFinding[]> {
    const lines = content.split(/\r?\n/);
    return filterFindings(scanLines(path, lines), options);
  }

  async scanDiff(diff: string, options?: ScanOptions): Promise<SecretFinding[]> {
    const findings: SecretFinding[] = [];
    let currentFile = "unknown";
    let newLine = 0;

    for (const raw of diff.split(/\r?\n/)) {
      if (raw.startsWith("diff --git ")) {
        const m = raw.match(/b\/(.+)$/);
        currentFile = m?.[1] ?? "unknown";
        newLine = 0;
        continue;
      }
      if (raw.startsWith("+++ ")) {
        const path = raw.slice(4).trim();
        if (path !== "/dev/null") {
          currentFile = path.startsWith("b/") ? path.slice(2) : path;
        }
        continue;
      }
      if (raw.startsWith("@@")) {
        const m = raw.match(/\+(\d+)/);
        newLine = m ? parseInt(m[1]!, 10) : 0;
        continue;
      }
      if (raw.startsWith("+") && !raw.startsWith("+++")) {
        const content = raw.slice(1);
        const lineFindings = scanLines(currentFile, [content]);
        for (const f of lineFindings) {
          // scanLines reports line 1 for the single line; remap to diff line
          findings.push({
            file: f.file,
            line: f.ruleId.endsWith("-file") ? 1 : newLine,
            ruleId: f.ruleId,
          });
        }
        // Path-based rules once per file in the diff
        newLine++;
      } else if (raw.startsWith(" ") || raw.startsWith("-")) {
        if (raw.startsWith(" ")) newLine++;
        // deleted lines don't advance new-file line counter beyond space handling
        if (raw.startsWith("-")) {
          // no newLine increment
        }
      }
    }

    // Also flag entire .env / master.key files appearing as new files in the diff
    const newFiles = [...diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((m) => m[1]!);
    for (const file of newFiles) {
      if (isEnvFile(file) || isMasterKeyFile(file)) {
        const ruleId = isMasterKeyFile(file) ? "rails-master-key-file" : "dotenv-file";
        findings.push({ file, line: 1, ruleId });
      }
    }

    // Deduplicate
    const seen = new Set<string>();
    const unique: SecretFinding[] = [];
    for (const f of findings) {
      const key = `${f.ruleId}:${f.file}:${f.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(f);
    }

    return filterFindings(unique, options);
  }
}

/** Hash content for allowlist fingerprints without storing secrets. */
export function contentFingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}
