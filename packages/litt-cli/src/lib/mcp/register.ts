/**
 * Register MCP server tools into a ToolRegistry.
 *
 * Each remote tool becomes a normal registry entry (`mcp.<server>_<tool>`),
 * so it flows through the same approval, execution and evidence paths as
 * built-in tools — no second tool pipeline.
 *
 * Failure isolation: one unreachable or malformed server never prevents the
 * others from registering, and a failure is reported (not swallowed) so the
 * CLI can say which capability is actually missing.
 */

import type { ToolEntry, ToolRegistry, ToolResult } from "@litt/agent-core";
import { McpError, McpStdioClient, type McpRemoteTool } from "./client.js";
import {
  loadMcpConfig,
  type LoadMcpConfigOptions,
  type McpServerConfig,
} from "./config.js";

export interface McpServerReport {
  name: string;
  command: string;
  connected: boolean;
  tools: string[];
  error?: string;
}

export interface McpRegistrationReport {
  servers: McpServerReport[];
  toolCount: number;
  /** Configuration errors (bad JSON, invalid entries). */
  configErrors: string[];
  /** True when any server failed to connect. */
  degraded: boolean;
  dispose: () => Promise<void>;
}

export interface RegisterMcpOptions extends LoadMcpConfigOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Tool id prefix; defaults to "mcp". */
  prefix?: string;
  /** Per-server stderr sink (already sanitised by the client). */
  onStderr?: (server: string, line: string) => void;
  /** Test seam. */
  createClient?: (config: McpServerConfig) => McpStdioClient;
}

/** Sanitise a server/tool name into a registry-safe segment. */
export function toToolIdSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "tool";
}

function describeError(error: unknown): string {
  if (error instanceof McpError) return `${error.code}: ${error.message}`.slice(0, 400);
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 400);
}

function toToolResult(server: string, tool: string, outcome: { ok: boolean; text: string; structured?: unknown }): ToolResult {
  return {
    status: outcome.ok ? "success" : "failed",
    success: outcome.ok,
    message: outcome.text,
    data: {
      server,
      tool,
      ...(outcome.structured !== undefined ? { structured: outcome.structured } : {}),
    },
  };
}

function entryFor(
  server: McpServerConfig,
  client: McpStdioClient,
  tool: McpRemoteTool,
  prefix: string,
  timeoutMs: number,
): ToolEntry {
  const id = `${prefix}.${toToolIdSegment(server.name)}_${toToolIdSegment(tool.name)}`;
  const description =
    tool.description.trim() ||
    `MCP tool "${tool.name}" provided by server "${server.name}".`;

  return {
    definition: {
      id,
      name: `${server.name}:${tool.name}`,
      description: description.slice(0, 400),
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
    },
    metadata: {
      projectScoped: false,
      mutating: !tool.readOnly,
      readOnly: tool.readOnly,
    },
    handler: async (_ctx, args) => {
      try {
        const outcome = await client.callTool(tool.name, args, { timeoutMs });
        return toToolResult(server.name, tool.name, outcome);
      } catch (error) {
        if (error instanceof McpError && error.code === "cancelled") {
          return {
            status: "cancelled",
            success: false,
            message: `MCP tool ${server.name}:${tool.name} was cancelled.`,
            data: { server: server.name, tool: tool.name, code: error.code },
          };
        }
        return {
          status: "failed",
          success: false,
          message: `MCP tool ${server.name}:${tool.name} failed — ${describeError(error)}`,
          data: { server: server.name, tool: tool.name },
        };
      }
    },
  };
}

/**
 * Discover every configured MCP server and register its tools.
 * Never throws for configuration or connection problems — inspect the report.
 */
export async function registerMcpTools(
  registry: ToolRegistry,
  options: RegisterMcpOptions = {},
): Promise<McpRegistrationReport> {
  const prefix = options.prefix ?? "mcp";
  const timeoutMs = options.timeoutMs;
  const loaded = await loadMcpConfig(options);
  const clients: McpStdioClient[] = [];
  const servers: McpServerReport[] = [];
  let toolCount = 0;

  for (const server of loaded.servers) {
    if (options.signal?.aborted) {
      servers.push({
        name: server.name,
        command: server.command,
        connected: false,
        tools: [],
        error: "cancelled: discovery aborted",
      });
      continue;
    }

    const client =
      options.createClient?.(server) ??
      new McpStdioClient(server, {
        ...(options.onStderr ? { onStderr: (line) => options.onStderr?.(server.name, line) } : {}),
      });
    clients.push(client);

    try {
      await client.connect(options.signal);
      const tools = await client.listTools(options.signal);
      for (const tool of tools) {
        registry.register(entryFor(server, client, tool, prefix, timeoutMs ?? server.timeoutMs));
      }
      toolCount += tools.length;
      servers.push({
        name: server.name,
        command: server.command,
        connected: true,
        tools: tools.map((t) => t.name),
      });
    } catch (error) {
      servers.push({
        name: server.name,
        command: server.command,
        connected: false,
        tools: [],
        error: describeError(error),
      });
    }
  }

  const dispose = async (): Promise<void> => {
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  };

  return {
    servers,
    toolCount,
    configErrors: loaded.errors,
    degraded: servers.some((s) => !s.connected) || loaded.errors.length > 0,
    dispose,
  };
}

/** Configured server names without starting anything (for diagnostics). */
export async function configuredMcpServers(
  options: LoadMcpConfigOptions = {},
): Promise<{ names: string[]; errors: string[]; sources: string[] }> {
  const loaded = await loadMcpConfig(options);
  return {
    names: loaded.servers.map((s) => s.name),
    errors: loaded.errors,
    sources: loaded.sources,
  };
}
