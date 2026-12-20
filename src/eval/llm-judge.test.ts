import { describe, it, expect, vi } from "vitest";
import {
  buildJudgeUserPayload,
  createFetchJudgeTransport,
  formatLlmJudgeLine,
  isLlmJudgeEnabled,
  runLlmJudge,
  type JudgeTransport,
} from "./llm-judge.js";
import type { CaseResult, EvalCase } from "./types.js";

const evalCase: EvalCase = {
  id: "case-a",
  prompt: "write src/a.ts with API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz",
  graders: [{ type: "file", path: "src/a.ts", exists: true }],
};

const caseResult: CaseResult = {
  id: "case-a",
  passed: true,
  durationMs: 10,
  graders: [{ graderType: "file", passed: true, reason: "exists" }],
  artifacts: {
    durationMs: 10,
    blocks: [],
    checkResults: [],
    runLogText: "API_KEY=sk-ant-abcdefghijklmnopqrstuvwxyz",
  },
};

describe("isLlmJudgeEnabled", () => {
  it("is disabled by default", () => {
    expect(isLlmJudgeEnabled(false, {})).toBe(false);
    expect(isLlmJudgeEnabled(undefined, {})).toBe(false);
  });

  it("enables via CLI flag", () => {
    expect(isLlmJudgeEnabled(true, {})).toBe(true);
  });

  it("enables via EVAL_LLM_JUDGE or PI_HARNESS_EVAL_LLM_JUDGE", () => {
    expect(isLlmJudgeEnabled(false, { EVAL_LLM_JUDGE: "1" })).toBe(true);
    expect(isLlmJudgeEnabled(false, { PI_HARNESS_EVAL_LLM_JUDGE: "true" })).toBe(true);
    expect(isLlmJudgeEnabled(false, { EVAL_LLM_JUDGE: "0" })).toBe(false);
  });
});

describe("buildJudgeUserPayload", () => {
  it("redacts secrets from prompt and log summaries", () => {
    const payload = buildJudgeUserPayload({ evalCase, caseResult });
    expect(payload).not.toMatch(/sk-ant-abcdefghijklmnopqrstuvwxyz/);
    expect(payload).toContain("[REDACTED]");
    expect(payload).toContain("case-a");
  });
});

describe("runLlmJudge", () => {
  it("records advisory score from a successful transport", async () => {
    const transport: JudgeTransport = async () => ({
      text: JSON.stringify({ score: 88, rationale: "Looks solid." }),
      model: "mock-judge",
    });
    const advisory = await runLlmJudge(
      { evalCase, caseResult },
      { enabled: true, transport },
      {}
    );
    expect(advisory.enabled).toBe(true);
    expect(advisory.score).toBe(88);
    expect(advisory.rationale).toContain("solid");
    expect(advisory.model).toBe("mock-judge");
    expect(advisory.error).toBeUndefined();
  });

  it("records error on malformed response without throwing", async () => {
    const transport: JudgeTransport = async () => ({
      text: "not-json",
      model: "mock-judge",
    });
    const advisory = await runLlmJudge(
      { evalCase, caseResult },
      { enabled: true, transport },
      {}
    );
    expect(advisory.score).toBeUndefined();
    expect(advisory.error).toMatch(/malformed/i);
  });

  it("records timeout errors from aborted transport", async () => {
    const transport: JudgeTransport = async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    };
    const advisory = await runLlmJudge(
      { evalCase, caseResult },
      { enabled: true, transport, timeoutMs: 5 },
      {}
    );
    expect(advisory.error).toMatch(/timeout/i);
  });

  it("redacts secrets from judge rationale", async () => {
    const transport: JudgeTransport = async () => ({
      text: JSON.stringify({
        score: 10,
        rationale: "Found sk-ant-abcdefghijklmnopqrstuvwxyz in output",
      }),
    });
    const advisory = await runLlmJudge(
      { evalCase, caseResult },
      { enabled: true, transport },
      {}
    );
    expect(advisory.rationale).not.toMatch(/sk-ant-abcdefghijklmnopqrstuvwxyz/);
    expect(formatLlmJudgeLine(advisory)).not.toMatch(/sk-ant-abcdefghijklmnopqrstuvwxyz/);
  });

  it("reports missing endpoint when opted in without transport/url", async () => {
    const advisory = await runLlmJudge(
      { evalCase, caseResult },
      { enabled: true },
      {}
    );
    expect(advisory.error).toMatch(/endpoint/i);
  });
});

describe("createFetchJudgeTransport", () => {
  it("parses OpenAI-style chat completions via injected fetch", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        model: "unit-model",
        choices: [
          {
            message: {
              content: JSON.stringify({ score: 70, rationale: "ok" }),
            },
          },
        ],
      }),
      text: async () => "",
    })) as unknown as typeof fetch;

    const transport = createFetchJudgeTransport({
      url: "https://example.invalid/v1/chat/completions",
      model: "unit-model",
      apiKey: "sk-test-not-a-real-key-aaaaaaaaaa",
      fetchImpl,
    });

    const res = await transport({
      system: "sys",
      user: "user",
      model: "unit-model",
      timeoutMs: 1000,
    });
    expect(res.model).toBe("unit-model");
    expect(JSON.parse(res.text).score).toBe(70);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
