/**
 * litt mcp — Model Context Protocol servers.
 *
 *   litt mcp list            discover configured servers and their tools
 *   litt mcp status          show config sources only (starts nothing)
 *   litt mcp call <srv> <t> [json]
 *                            invoke a tool on one server (real round-trip)
 *
 * Servers come from ~/.litt/mcp.json and/or LITT_MCP_SERVERS (see
 * lib/mcp/config.ts). Nothing is spawned for `status`, and discovery is
 * read-only: `list` calls tools/list, never tools/call.
 *
 * Security: tool arguments are printed only on --verbose, server stderr is
 * shown only as a bounded, sanitised tail, and no inherited env is exposed.
 */

import { createDefaultRegistry } from "@litt/agent-core";
import { McpStdioClient } from "../lib/mcp/client.js";
import { loadMcpConfig } from "../lib/mcp/config.js";
import { configuredMcpServers, registerMcpTools, toToolIdSegment } from "../lib/mcp/register.js";
import { ok, fail, warn, header, label, value, c } from "../lib/utils.js";

function parseJsonArgs(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail("Arguments must be a JSON object.");
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    fail(`Arguments are not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export async function mcpCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? "list").toLowerCase();
  const verbose = args.includes("--verbose");
  const rest = args.slice(1).filter((a) => a !== "--verbose");

  if (sub === "status") {
    const info = await configuredMcpServers();
    header("MCP Status");
    console.log(`${label("Config sources:")} ${value(info.sources.length ? info.sources.join(", ") : "none", info.sources.length ? undefined : c.dim)}`);
    console.log(`${label("Servers:")} ${value(info.names.length ? info.names.join(", ") : "none configured", info.names.length ? c.green : c.dim)}`);
    for (const error of info.errors) warn(error);
    if (!info.names.length) {
      console.log();
      console.error(`${c.dim}  Add servers in ~/.litt/mcp.json or LITT_MCP_SERVERS.${c.reset}`);
    }
    return info.errors.length ? 1 : 0;
  }

  if (sub === "list") {
    header("MCP Servers");
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.once("SIGINT", onSigint);

    const registry = createDefaultRegistry();
    let report: Awaited<ReturnType<typeof registerMcpTools>> | null = null;
    try {
      report = await registerMcpTools(registry, { signal: controller.signal });

      if (!report.servers.length) {
        console.log(`${label("Servers:")} ${value("none configured", c.dim)}`);
        for (const error of report.configErrors) warn(error);
        console.error(`${c.dim}  Add servers in ~/.litt/mcp.json or LITT_MCP_SERVERS.${c.reset}`);
        return report.configErrors.length ? 1 : 0;
      }

      for (const server of report.servers) {
        if (server.connected) {
          ok(`${server.name} — ${server.tools.length} tool${server.tools.length === 1 ? "" : "s"}`);
          console.log(`${label("  Command:")} ${value(server.command, c.dim)}`);
          for (const tool of server.tools) {
            const entry = registry.get(`mcp.${toToolIdSegment(server.name)}_${toToolIdSegment(tool)}`);
            console.log(`  ${value(tool, c.green)}${entry ? ` ${c.dim}${entry.definition.description.slice(0, 100)}${c.reset}` : ""}`);
          }
        } else {
          fail(`${server.name} — unavailable`);
          console.error(`${c.dim}  ${server.error ?? "unknown error"}${c.reset}`);
        }
      }
      for (const error of report.configErrors) warn(error);

      console.log();
      console.log(`${label("Registered tools:")} ${value(String(report.toolCount), report.toolCount ? c.green : c.yellow)}`);
      const connected = report.servers.filter((s) => s.connected).length;
      // Exit non-zero only when a capability the user configured is entirely
      // unusable — partial degradation is reported but stays usable.
      return connected === 0 || report.configErrors.length ? 1 : 0;
    } finally {
      process.removeListener("SIGINT", onSigint);
      await report?.dispose?.();
    }
  }

  if (sub === "call") {
    const serverName = rest[0];
    const toolName = rest[1];
    if (!serverName || !toolName) {
      fail("Usage: litt mcp call <server> <tool> [json-args]");
      return 2;
    }
    const parsedArgs = parseJsonArgs(rest[2]);
    if (!parsedArgs) return 2;
    if (verbose) console.log(`${c.dim}args: ${JSON.stringify(parsedArgs)}${c.reset}`);

    const loaded = await loadMcpConfig();
    const server = loaded.servers.find((s) => s.name === serverName);
    if (!server) {
      fail(`Unknown MCP server: ${serverName}`);
      if (loaded.servers.length) console.error(`${c.dim}  Configured: ${loaded.servers.map((s) => s.name).join(", ")}${c.reset}`);
      return 1;
    }

    const client = new McpStdioClient(server);
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.once("SIGINT", onSigint);
    try {
      await client.connect(controller.signal);
      const outcome = await client.callTool(toolName, parsedArgs, {
        signal: controller.signal,
        timeoutMs: server.timeoutMs,
      });
      if (outcome.ok) ok(`${serverName}:${toolName}`);
      else fail(`${serverName}:${toolName} returned an error`);
      console.log(outcome.text);
      return outcome.ok ? 0 : 1;
    } catch (error) {
      fail(`MCP call failed: ${error instanceof Error ? error.message : String(error)}`);
      const tail = client.stderrTail().trim();
      if (verbose && tail) console.error(`${c.dim}${tail}${c.reset}`);
      return 1;
    } finally {
      process.removeListener("SIGINT", onSigint);
      await client.close().catch(() => undefined);
    }
  }

  fail(`Unknown mcp subcommand: ${sub}`);
  console.error(`${c.dim}  Usage: litt mcp [list|status|call <server> <tool> [json]]${c.reset}`);
  return 2;
}
