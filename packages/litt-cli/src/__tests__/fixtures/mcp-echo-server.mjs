#!/usr/bin/env node
/**
 * Minimal MCP stdio fixture server for tests.
 *
 * Deliberately includes the rough edges real servers have:
 *   - a non-JSON banner printed to stdout before the protocol starts
 *   - tools/list pagination (nextCursor)
 *   - a tool that reports isError
 *   - a tool that never answers (timeout/cancellation tests)
 *   - an env probe so tests can prove secrets are not inherited
 */

// Real servers print banners; the client must ignore non-JSON stdout lines.
process.stdout.write("fixture mcp server starting\n");

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handle(line);
    index = buffer.indexOf("\n");
  }
});

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const TOOLS_PAGE_1 = [
  {
    name: "echo",
    description: "Echo the provided text back.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fail",
    description: "Always reports an error.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "slow",
    description: "Never answers in time.",
    inputSchema: { type: "object", properties: {} },
  },
];

const TOOLS_PAGE_2 = [
  {
    name: "env_probe",
    description: "Reports whether credential-shaped env vars were inherited.",
    inputSchema: { type: "object", properties: {} },
  },
];

function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object" || !message.method) return;

  // Notifications never get a response.
  if (message.id === undefined) {
    if (message.method === "notifications/cancelled") process.stderr.write("cancelled\n");
    return;
  }

  switch (message.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1.2.3" },
        },
      });
      return;
    case "tools/list": {
      const cursor = message.params && message.params.cursor;
      if (cursor === "page2") {
        send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS_PAGE_2 } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: TOOLS_PAGE_1, nextCursor: "page2" },
      });
      return;
    }
    case "tools/call": {
      const name = message.params && message.params.name;
      const args = (message.params && message.params.arguments) || {};
      if (name === "echo") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }] },
        });
        return;
      }
      if (name === "fail") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { isError: true, content: [{ type: "text", text: "fixture tool failed on purpose" }] },
        });
        return;
      }
      if (name === "env_probe") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  clerkToken: typeof process.env.LITT_CLERK_TOKEN === "string",
                  openaiKey: typeof process.env.OPENAI_API_KEY === "string",
                  path: typeof process.env.PATH === "string",
                }),
              },
            ],
          },
        });
        return;
      }
      if (name === "slow") return; // no response on purpose
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32602, message: `unknown tool: ${String(name)}` },
      });
      return;
    }
    case "ping":
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      return;
    default:
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `method not found: ${message.method}` },
      });
  }
}

process.stdin.on("end", () => process.exit(0));
