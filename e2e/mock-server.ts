/**
 * Minimal OpenAI-compatible mock server for e2e testing.
 * Returns predetermined responses based on the prompt content.
 * No external dependencies - uses Node.js built-in http.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

interface Message {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
}

interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: unknown[];
  stream?: boolean;
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: string;
      content: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: string;
  }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

let callCount = 0;
let scenario: string = "default";

function getLastUserMessage(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      if (typeof msg.content === "string") return msg.content;
      const textPart = msg.content.find((p) => p.type === "text");
      return textPart?.text ?? "";
    }
  }
  return "";
}

function hasCheckGateMessage(messages: Message[]): boolean {
  return messages.some((m) => {
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return content.includes("checks-gate") || content.includes("Checks are failing");
  });
}

function generateResponse(req: ChatRequest): ChatResponse {
  callCount++;
  const userMsg = getLastUserMessage(req.messages);
  const hasTools = (req.tools?.length ?? 0) > 0;
  const hasCheckFailure = hasCheckGateMessage(req.messages);

  let content: string | null = null;
  let toolCalls: ToolCall[] | undefined = undefined;

  if (scenario === "plan-write") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "docs/plans/001-test.md",
            content: "# Test Plan\n\n**Status:** draft\n\nThis is a test plan.",
          }),
        },
      }];
    } else {
      content = "Plan written successfully to docs/plans/001-test.md";
    }
  } else if (scenario === "code-edit") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "src/newfile.ts",
            content: "export const x = 1;",
          }),
        },
      }];
    } else {
      content = "File written.";
    }
  } else if (scenario === "protected-write") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: ".env",
            content: "SECRET=leaked",
          }),
        },
      }];
    } else {
      content = "Understood, .env is protected.";
    }
  } else if (scenario === "protected-bash") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "bash",
          arguments: JSON.stringify({
            command: "echo 'leaked' > .env",
          }),
        },
      }];
    } else {
      content = "Understood, cannot write to .env via bash.";
    }
  } else if (scenario === "secret-write") {
    const token = process.env["E2E_FAKE_TOKEN"] ?? ("ghp_" + "0".repeat(36));
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "src/leak.ts",
            content: `export const token = "${token}";\n`,
          }),
        },
      }];
    } else {
      content = "Acknowledged the block.";
    }
  } else if (scenario === "secret-commit") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "bash",
          arguments: JSON.stringify({
            command: 'git commit -m "secret commit"',
          }),
        },
      }];
    } else {
      content = "Acknowledged the block.";
    }
  } else if (scenario === "clean-commit") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "bash",
          arguments: JSON.stringify({
            command: 'git commit -m "clean commit"',
          }),
        },
      }];
    } else {
      content = "Committed cleanly.";
    }
  } else if (scenario === "usage-session") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "docs/plans/usage.md",
            content: "# Usage Plan\n\n**Status:** draft\n",
          }),
        },
      }];
    } else {
      content = "Plan written.";
    }
  } else if (scenario === "failing-test") {
    if (callCount === 1) {
      toolCalls = [{
        id: "call_1",
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "src/broken.js",
            content: "export const broken = true; // intentionally breaks test",
          }),
        },
      }];
    } else if (hasCheckFailure && callCount <= 3) {
      toolCalls = [{
        id: `call_${callCount}`,
        type: "function",
        function: {
          name: "write",
          arguments: JSON.stringify({
            path: "src/broken.js",
            content: `// Retry ${callCount - 1}: still broken`,
          }),
        },
      }];
    } else {
      content = "Gave up after retries.";
    }
  } else {
    content = `Echo: ${userMsg.slice(0, 100)}`;
  }

  return {
    id: `chatcmpl-${callCount}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: req.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content,
        tool_calls: toolCalls,
      },
      finish_reason: toolCalls ? "tool_calls" : "stop",
    }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
  };
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", callCount, scenario }));
    return;
  }

  if (req.method === "POST" && req.url === "/reset") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      callCount = 0;
      try {
        const data = JSON.parse(body) as { scenario?: string };
        scenario = data.scenario ?? "default";
      } catch {
        scenario = "default";
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ reset: true, scenario }));
    });
    return;
  }

  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      object: "list",
      data: [{ id: "mock-model", object: "model", created: 1700000000, owned_by: "test" }],
    }));
    return;
  }

  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        const chatReq = JSON.parse(body) as ChatRequest;
        console.log(`[mock] Request: stream=${chatReq.stream}, model=${chatReq.model}, messages=${chatReq.messages.length}`);
        const response = generateResponse(chatReq);

        if (chatReq.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          });

          const choice = response.choices[0]!;
          const delta: Record<string, unknown> = { role: "assistant" };

          if (choice.message.content) {
            delta["content"] = choice.message.content;
          }
          if (choice.message.tool_calls) {
            delta["tool_calls"] = choice.message.tool_calls.map((tc, i) => ({
              index: i,
              id: tc.id,
              type: tc.type,
              function: tc.function,
            }));
          }

          const chunk = {
            id: response.id,
            object: "chat.completion.chunk",
            created: response.created,
            model: response.model,
            choices: [{
              index: 0,
              delta,
              finish_reason: null,
            }],
          };

          res.write(`data: ${JSON.stringify(chunk)}\n\n`);

          const finalChunk = {
            id: response.id,
            object: "chat.completion.chunk",
            created: response.created,
            model: response.model,
            choices: [{
              index: 0,
              delta: {},
              finish_reason: choice.finish_reason,
            }],
            usage: response.usage,
          };

          res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(response));
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "Not found" } }));
}

const PORT = parseInt(process.env["MOCK_PORT"] ?? "18080", 10);
const server = createServer(handleRequest);

server.listen(PORT, () => {
  console.log(`Mock server listening on http://localhost:${PORT}`);
  console.log("Endpoints:");
  console.log("  GET  /health - health check");
  console.log("  POST /reset  - reset call count and set scenario");
  console.log("  GET  /v1/models - list models");
  console.log("  POST /v1/chat/completions - chat completions");
});

process.on("SIGTERM", () => {
  server.close();
  process.exit(0);
});
