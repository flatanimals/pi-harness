/**
 * Extension that registers the mock provider for e2e testing.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MOCK_PORT = process.env["MOCK_PORT"] ?? "18080";

export default function mockProvider(pi: ExtensionAPI): void {
  pi.registerProvider("mock", {
    name: "Mock Provider",
    baseUrl: `http://localhost:${MOCK_PORT}/v1`,
    apiKey: "test-key",
    api: "openai-completions",
    models: [{
      id: "mock-model",
      name: "Mock Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    }],
  });
}
