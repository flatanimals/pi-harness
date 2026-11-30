/**
 * Redaction helpers — never log or print secret values.
 */

const REDACTED = "[REDACTED]";

/** Replace likely secret-looking substrings in free-form text. */
export function redactSecrets(text: string): string {
  let out = text;

  // Private key blocks
  out = out.replace(
    /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g,
    `-----BEGIN PRIVATE KEY-----\n${REDACTED}\n-----END PRIVATE KEY-----`
  );

  // Common token/key prefixes with long material
  out = out.replace(/\b(AKIA)[0-9A-Z]{16}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{20,}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(xox[baprs]-)[A-Za-z0-9-]{10,}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_)[A-Za-z0-9]{10,}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(sk-ant-)[A-Za-z0-9_-]{20,}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(sk-proj-)[A-Za-z0-9_-]{20,}\b/g, `$1${REDACTED}`);
  out = out.replace(/\b(sk-)[A-Za-z0-9]{20,}\b/g, `$1${REDACTED}`);

  // Assignment-style secrets: KEY=value / KEY: value
  out = out.replace(
    /\b([A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?))\s*([=:])\s*(["']?)[^\s"'\\]+(\3)/gi,
    `$1$2$3${REDACTED}$3`
  );

  return out;
}

/** Stable fingerprint for allowlisting without storing the secret. */
export function fingerprintFinding(file: string, line: number, ruleId: string): string {
  return `${ruleId}:${file}:${line}`;
}

export { REDACTED };
