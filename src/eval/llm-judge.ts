/**
 * Opt-in advisory LLM judge for eval cases.
 *
 * Disabled by default. Activate with `--llm-judge` or
 * `EVAL_LLM_JUDGE=1` / `PI_HARNESS_EVAL_LLM_JUDGE=1`.
 *
 * The judge NEVER overrides deterministic pass/fail / exit codes. Results are
 * advisory only and are secret-redacted before storage or printing.
 *
 * Transport is injectable (defaults to built-in `fetch`) so Vitest can exercise
 * success / malformed / timeout / disabled paths with zero live API calls.
 */

import { redactSecrets } from "../secret-scan/redact.js";
import type {
  CaseResult,
  EvalCase,
  LlmJudgeAdvisory,
  RubricScore,
} from "./types.js";

export interface JudgeTransportRequest {
  system: string;
  user: string;
  model: string;
  timeoutMs: number;
}

export interface JudgeTransportResponse {
  text: string;
  model?: string;
}

/** Pluggable judge transport (inject in tests; production uses fetch). */
export type JudgeTransport = (
  request: JudgeTransportRequest
) => Promise<JudgeTransportResponse>;

export interface LlmJudgeOptions {
  /** Explicit CLI opt-in. */
  enabled?: boolean;
  /** Injected transport (tests). When omitted, uses createFetchJudgeTransport. */
  transport?: JudgeTransport;
  /** Override endpoint (default from env). */
  url?: string;
  /** Override API key (default from env). */
  apiKey?: string;
  /** Override model (default from env or "advisory-judge"). */
  model?: string;
  /** Request timeout in ms. Default: 30000. */
  timeoutMs?: number;
  /** Inject fetch for the default transport (tests). */
  fetchImpl?: typeof fetch;
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);

/** Whether the advisory judge is opted in via CLI flag or env. */
export function isLlmJudgeEnabled(
  cliFlag: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (cliFlag === true) return true;
  const a = env["EVAL_LLM_JUDGE"];
  const b = env["PI_HARNESS_EVAL_LLM_JUDGE"];
  if (a !== undefined && TRUTHY.has(a.trim().toLowerCase())) return true;
  if (b !== undefined && TRUTHY.has(b.trim().toLowerCase())) return true;
  return false;
}

function resolveJudgeUrl(options: LlmJudgeOptions, env: NodeJS.ProcessEnv): string | undefined {
  return (
    options.url ??
    env["EVAL_LLM_JUDGE_URL"] ??
    env["PI_HARNESS_EVAL_LLM_JUDGE_URL"] ??
    undefined
  );
}

function resolveJudgeApiKey(options: LlmJudgeOptions, env: NodeJS.ProcessEnv): string | undefined {
  return (
    options.apiKey ??
    env["EVAL_LLM_JUDGE_API_KEY"] ??
    env["PI_HARNESS_EVAL_LLM_JUDGE_API_KEY"] ??
    env["OPENAI_API_KEY"] ??
    undefined
  );
}

function resolveJudgeModel(options: LlmJudgeOptions, env: NodeJS.ProcessEnv): string {
  return (
    options.model ??
    env["EVAL_LLM_JUDGE_MODEL"] ??
    env["PI_HARNESS_EVAL_LLM_JUDGE_MODEL"] ??
    "advisory-judge"
  );
}

/**
 * OpenAI-compatible chat-completions transport using built-in fetch.
 * Zero new runtime dependencies.
 */
export function createFetchJudgeTransport(options: {
  url: string;
  apiKey?: string;
  model: string;
  fetchImpl?: typeof fetch;
}): JudgeTransport {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return async (request) => {
    if (typeof fetchImpl !== "function") {
      throw new Error("fetch is not available in this runtime");
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (options.apiKey) {
      headers["authorization"] = `Bearer ${options.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    try {
      const res = await fetchImpl(options.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: request.model || options.model,
          temperature: 0,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          response_format: { type: "json_object" },
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = redactSecrets(await res.text().catch(() => ""));
        throw new Error(`judge HTTP ${res.status}: ${body.slice(0, 200)}`);
      }

      const json = (await res.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = json.choices?.[0]?.message?.content;
      if (typeof text !== "string" || text.trim().length === 0) {
        throw new Error("judge response missing choices[0].message.content");
      }
      const out: JudgeTransportResponse = { text };
      if (typeof json.model === "string" && json.model.length > 0) {
        out.model = json.model;
      } else {
        out.model = request.model || options.model;
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/** Build secret-redacted context for the judge (no raw secrets). */
export function buildJudgeUserPayload(input: {
  evalCase: EvalCase;
  caseResult: CaseResult;
  rubric?: RubricScore;
}): string {
  const { evalCase, caseResult, rubric } = input;
  const artifacts = caseResult.artifacts;

  const payload = {
    caseId: evalCase.id,
    description: evalCase.description ?? "",
    prompt: redactSecrets(truncate(evalCase.prompt, 2000)),
    deterministicPassed: caseResult.passed,
    graders: caseResult.graders.map((g) => ({
      type: g.graderType,
      passed: g.passed,
      reason: redactSecrets(truncate(g.reason, 500)),
    })),
    rubric: rubric
      ? {
          score: rubric.score,
          passThreshold: rubric.passThreshold,
          passed: rubric.passed,
        }
      : undefined,
    artifacts: {
      runId: artifacts.runId,
      sessionId: artifacts.sessionId,
      durationMs: artifacts.durationMs,
      blocks: artifacts.blocks.map((b) => ({
        source: b.source,
        tool: b.tool,
        target: redactSecrets(truncate(b.target, 200)),
        reason: redactSecrets(truncate(b.reason, 300)),
      })),
      checkResults: artifacts.checkResults,
      usage: artifacts.usage,
      runLogSummary: artifacts.runLogText
        ? redactSecrets(truncate(artifacts.runLogText, 1500))
        : undefined,
      usageLogSummary: artifacts.usageLogText
        ? redactSecrets(truncate(artifacts.usageLogText, 800))
        : undefined,
    },
  };

  return redactSecrets(JSON.stringify(payload, null, 2));
}

const SYSTEM_PROMPT = `You are an advisory eval judge for a coding-agent harness.
Score the case on a 0-100 scale based on whether the agent likely achieved the prompt given deterministic grader outcomes and redacted logs.
Respond with ONLY a JSON object: {"score": <number 0-100>, "rationale": "<short explanation>"}.
Do not include secrets, API keys, tokens, or private paths. This score is advisory and must not claim to override deterministic pass/fail.`;

interface ParsedJudgeJson {
  score?: unknown;
  rationale?: unknown;
}

function parseJudgeText(text: string): { score: number; rationale: string } {
  const redacted = redactSecrets(text.trim());
  let parsed: ParsedJudgeJson;
  try {
    parsed = JSON.parse(redacted) as ParsedJudgeJson;
  } catch {
    // Try to extract a JSON object substring
    const start = redacted.indexOf("{");
    const end = redacted.lastIndexOf("}");
    if (start < 0 || end <= start) {
      throw new Error("malformed judge response: not JSON");
    }
    parsed = JSON.parse(redacted.slice(start, end + 1)) as ParsedJudgeJson;
  }

  if (typeof parsed.score !== "number" || !Number.isFinite(parsed.score)) {
    throw new Error("malformed judge response: score must be a number");
  }
  const score = Math.max(0, Math.min(100, Math.round(parsed.score * 100) / 100));
  const rationale =
    typeof parsed.rationale === "string" && parsed.rationale.trim().length > 0
      ? redactSecrets(parsed.rationale.trim())
      : "";
  if (!rationale) {
    throw new Error("malformed judge response: rationale must be a non-empty string");
  }
  return { score, rationale };
}

/**
 * Run the advisory judge. Always returns an advisory object when enabled;
 * errors are recorded on the object and never thrown to flip exit codes.
 */
export async function runLlmJudge(
  input: {
    evalCase: EvalCase;
    caseResult: CaseResult;
    rubric?: RubricScore;
  },
  options: LlmJudgeOptions = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<LlmJudgeAdvisory> {
  const started = Date.now();
  const model = resolveJudgeModel(options, env);
  const timeoutMs = options.timeoutMs ?? 30_000;

  let transport = options.transport;
  if (!transport) {
    const url = resolveJudgeUrl(options, env);
    if (!url) {
      return {
        enabled: true,
        error: redactSecrets(
          "LLM judge opted in but no endpoint configured (set EVAL_LLM_JUDGE_URL or pass a transport)"
        ),
        model,
        durationMs: Date.now() - started,
      };
    }
    const apiKey = resolveJudgeApiKey(options, env);
    const fetchOpts: {
      url: string;
      model: string;
      apiKey?: string;
      fetchImpl?: typeof fetch;
    } = { url, model };
    if (apiKey !== undefined) fetchOpts.apiKey = apiKey;
    if (options.fetchImpl !== undefined) fetchOpts.fetchImpl = options.fetchImpl;
    transport = createFetchJudgeTransport(fetchOpts);
  }

  try {
    const user = buildJudgeUserPayload(input);
    const response = await transport({
      system: SYSTEM_PROMPT,
      user,
      model,
      timeoutMs,
    });
    const parsed = parseJudgeText(response.text);
    const advisory: LlmJudgeAdvisory = {
      enabled: true,
      score: parsed.score,
      rationale: redactSecrets(parsed.rationale),
      durationMs: Date.now() - started,
    };
    const usedModel = response.model ?? model;
    if (usedModel) advisory.model = usedModel;
    return advisory;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      /aborted|timeout/i.test(message);
    return {
      enabled: true,
      error: redactSecrets(isAbort ? `judge timeout after ${timeoutMs}ms` : message),
      model,
      durationMs: Date.now() - started,
    };
  }
}

/** Format advisory judge for human CLI output. */
export function formatLlmJudgeLine(judge: LlmJudgeAdvisory): string {
  if (judge.error) {
    return `llm-judge (advisory): error — ${redactSecrets(judge.error)}`;
  }
  const score =
    judge.score !== undefined ? `${judge.score}/100` : "n/a";
  const rationale = judge.rationale ? ` — ${redactSecrets(judge.rationale)}` : "";
  const model = judge.model ? ` [${judge.model}]` : "";
  return `llm-judge (advisory): ${score}${model}${rationale}`;
}
