import { describe, it, expect } from "vitest";
import { BuiltinScanner } from "./builtin-scanner.js";

/** Build obviously fake fixture values at runtime so repo scanners don't flag source. */
function fakeAwsKey(): string {
  return "AKIA" + "A" + "B".repeat(15);
}

function fakeGithubToken(): string {
  return "ghp_" + "x".repeat(36);
}

function fakeSlackToken(): string {
  return "xoxb-" + "1".repeat(12) + "-" + "2".repeat(12) + "-" + "a".repeat(24);
}

function fakeStripeKey(): string {
  return "sk_live_" + "c".repeat(24);
}

function fakeOpenAiKey(): string {
  return "sk-" + "d".repeat(48);
}

function fakeAnthropicKey(): string {
  return "sk-ant-" + "e".repeat(40);
}

describe("BuiltinScanner", () => {
  const scanner = new BuiltinScanner();

  it("detects AWS access keys", async () => {
    const key = fakeAwsKey();
    const findings = await scanner.scanContent("cfg.ts", `const k = "${key}";`);
    expect(findings.some((f) => f.ruleId === "aws-access-key")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(key);
  });

  it("detects GitHub tokens", async () => {
    const token = fakeGithubToken();
    const findings = await scanner.scanContent("a.env", `GITHUB_TOKEN=${token}`);
    expect(findings.some((f) => f.ruleId === "github-token")).toBe(true);
  });

  it("detects Slack tokens", async () => {
    const token = fakeSlackToken();
    const findings = await scanner.scanContent("bot.ts", `token: "${token}"`);
    expect(findings.some((f) => f.ruleId === "slack-token")).toBe(true);
  });

  it("detects Stripe keys", async () => {
    const key = fakeStripeKey();
    const findings = await scanner.scanContent("pay.ts", `key=${key}`);
    expect(findings.some((f) => f.ruleId === "stripe-key")).toBe(true);
  });

  it("detects OpenAI-style keys", async () => {
    const key = fakeOpenAiKey();
    const findings = await scanner.scanContent("ai.ts", `OPENAI_API_KEY=${key}`);
    expect(findings.some((f) => f.ruleId === "openai-key")).toBe(true);
  });

  it("detects Anthropic-style keys", async () => {
    const key = fakeAnthropicKey();
    const findings = await scanner.scanContent("ai.ts", `ANTHROPIC_API_KEY=${key}`);
    expect(findings.some((f) => f.ruleId === "anthropic-key")).toBe(true);
  });

  it("detects private key blocks", async () => {
    const content = "-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----";
    const findings = await scanner.scanContent("id_rsa", content);
    expect(findings.some((f) => f.ruleId === "private-key-block")).toBe(true);
  });

  it("detects generic high-entropy KEY assignments", async () => {
    const value = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const findings = await scanner.scanContent("app.ts", `API_SECRET=${value}`);
    expect(findings.some((f) => f.ruleId === "generic-api-key")).toBe(true);
  });

  it("does not flag placeholders as generic keys", async () => {
    const findings = await scanner.scanContent("app.ts", `API_SECRET=changeme`);
    expect(findings.some((f) => f.ruleId === "generic-api-key")).toBe(false);
  });

  it("flags .env files", async () => {
    const findings = await scanner.scanContent(".env", "FOO=bar");
    expect(findings.some((f) => f.ruleId === "dotenv-file")).toBe(true);
  });

  it("flags .env.local and other .env.* variants", async () => {
    const findings = await scanner.scanContent(".env.local", "FOO=bar");
    expect(findings.some((f) => f.ruleId === "dotenv-file")).toBe(true);
  });

  it("does not flag .env.example / .env.sample / .env.template", async () => {
    for (const name of [".env.example", ".env.sample", ".env.template"]) {
      const findings = await scanner.scanContent(name, "FOO=bar\nAPI_KEY=placeholder");
      expect(findings.some((f) => f.ruleId === "dotenv-file")).toBe(false);
    }
  });

  it("flags master.key files", async () => {
    const findings = await scanner.scanContent("config/master.key", "a".repeat(32));
    expect(findings.some((f) => f.ruleId === "rails-master-key-file")).toBe(true);
  });

  it("detects secrets embedded in a bash command string", async () => {
    const token = fakeGithubToken();
    const findings = await scanner.scanContent(
      "<bash-command>",
      `echo 'token=${token}' > .env && curl -H "Authorization: Bearer ${token}" https://example.com`
    );
    expect(findings.some((f) => f.ruleId === "github-token")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("allowlists credentials.yml.enc paths", async () => {
    const findings = await scanner.scanContent(
      "config/credentials.yml.enc",
      fakeAwsKey(),
      { allowlist: { paths: ["credentials.yml.enc"] } }
    );
    expect(findings).toHaveLength(0);
  });

  it("scans diffs for added lines only", async () => {
    const key = fakeGithubToken();
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,1 +1,2 @@",
      " keep",
      `+const t = "${key}";`,
      "-old",
    ].join("\n");
    const findings = await scanner.scanDiff(diff);
    expect(findings.some((f) => f.ruleId === "github-token")).toBe(true);
    expect(findings[0]?.file).toBe("x.ts");
  });

  it("false negative: clean source has no findings", async () => {
    const findings = await scanner.scanContent(
      "src/math.ts",
      "export const add = (a: number, b: number) => a + b;\n"
    );
    expect(findings).toHaveLength(0);
  });
});
