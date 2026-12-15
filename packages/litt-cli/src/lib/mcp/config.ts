/**
 * MCP server configuration.
 *
 * Two sources, merged by name (env entry wins):
 *
 *   1. ~/.litt/mcp.json          — persistent local config
 *        { "mcpServers": { "name": { "command": "...", "args": [] } } }
 *      (the `mcpServers` object is the format Claude Desktop uses, so an
 *      existing config can be reused as-is; a bare array of server objects
 *      is also accepted)
 *
 *   2. LITT_MCP_SERVERS          — JSON array of server objects
 *        [{"name":"fs","command":"npx","args":["-y","some-mcp-server"]}]
 *
 * Nothing here starts a process. Validation is strict and every error
 * message names the offending field and server only — never an env value,
 * so a misconfigured secret cannot leak into `litt mcp list` output, the
 * doctor report, or a log line.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs: number;
}

export interface McpConfigLoadResult {
  servers: McpServerConfig[];
  errors: string[];
  sources: string[];
}

export const DEFAULT_MCP_TIMEOUT_MS = 20_000;
export const MIN_MCP_TIMEOUT_MS = 1_000;
export const MAX_MCP_TIMEOUT_MS = 120_000;

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** Path of the persistent MCP config file. */
export function mcpConfigPath(home: string = homedir()): string {
  return join(home, ".litt", "mcp.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function clampTimeout(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_MCP_TIMEOUT_MS;
  return Math.min(MAX_MCP_TIMEOUT_MS, Math.max(MIN_MCP_TIMEOUT_MS, Math.round(parsed)));
}

/**
 * Validate one raw server entry. Returns null (and records an error) when
 * the entry cannot be started safely.
 */
export function parseMcpServer(
  raw: unknown,
  fallbackName: string | null,
  origin: string,
  errors: string[],
): McpServerConfig | null {
  if (!isRecord(raw)) {
    errors.push(`${origin}: server entry is not an object`);
    return null;
  }

  const nameValue = typeof raw.name === "string" ? raw.name : fallbackName;
  const name = nameValue?.trim() ?? "";
  if (!name) {
    errors.push(`${origin}: server entry is missing "name"`);
    return null;
  }
  if (!SERVER_NAME_RE.test(name)) {
    errors.push(`${origin}: server "${name}" has an invalid name (letters, digits, "-" and "_" only, max 32 chars)`);
    return null;
  }

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command) {
    errors.push(`${origin}: server "${name}" is missing "command"`);
    return null;
  }

  let args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
      errors.push(`${origin}: server "${name}" has a non-string "args" entry`);
      return null;
    }
    args = raw.args as string[];
  }

  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    if (!isRecord(raw.env)) {
      errors.push(`${origin}: server "${name}" has a non-object "env"`);
      return null;
    }
    const entries: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value !== "string") {
        errors.push(`${origin}: server "${name}" env var ${key} is not a string`);
        return null;
      }
      entries.push([key, value]);
    }
    env = Object.fromEntries(entries);
  }

  if (raw.cwd !== undefined && typeof raw.cwd !== "string") {
    errors.push(`${origin}: server "${name}" has a non-string "cwd"`);
    return null;
  }

  return {
    name,
    command,
    args,
    ...(env ? { env } : {}),
    ...(typeof raw.cwd === "string" && raw.cwd.trim() ? { cwd: raw.cwd.trim() } : {}),
    timeoutMs: clampTimeout(raw.timeoutMs),
  };
}

/** Parse a JSON document into validated server configs. */
export function parseMcpConfig(
  raw: string | null | undefined,
  origin = "config",
): { servers: McpServerConfig[]; errors: string[] } {
  const errors: string[] = [];
  const servers: McpServerConfig[] = [];
  if (!raw || !raw.trim()) return { servers, errors };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    errors.push(`${origin}: not valid JSON`);
    return { servers, errors };
  }

  const seen = new Set<string>();
  const push = (config: McpServerConfig | null): void => {
    if (!config) return;
    if (seen.has(config.name)) {
      errors.push(`${origin}: duplicate server name "${config.name}"`);
      return;
    }
    seen.add(config.name);
    servers.push(config);
  };

  if (Array.isArray(parsed)) {
    for (const entry of parsed) push(parseMcpServer(entry, null, origin, errors));
    return { servers, errors };
  }

  if (isRecord(parsed)) {
    const container = isRecord(parsed.mcpServers)
      ? parsed.mcpServers
      : isRecord(parsed.servers)
        ? parsed.servers
        : null;
    if (container) {
      for (const [key, entry] of Object.entries(container)) {
        push(parseMcpServer(entry, key, origin, errors));
      }
      return { servers, errors };
    }
    // A single server object.
    push(parseMcpServer(parsed, null, origin, errors));
    return { servers, errors };
  }

  errors.push(`${origin}: expected an array, { mcpServers: {...} } or a server object`);
  return { servers, errors };
}

export interface LoadMcpConfigOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  filePath?: string;
  readFileImpl?: (path: string) => Promise<string>;
}

/**
 * Load MCP servers from the config file and the environment.
 * A missing config file is not an error; a malformed one is.
 */
export async function loadMcpConfig(options: LoadMcpConfigOptions = {}): Promise<McpConfigLoadResult> {
  const env = options.env ?? process.env;
  const readImpl = options.readFileImpl ?? ((path: string) => readFile(path, "utf8"));
  const filePath = options.filePath ?? mcpConfigPath(options.home ?? homedir());

  const errors: string[] = [];
  const sources: string[] = [];
  const byName = new Map<string, McpServerConfig>();

  let fileRaw: string | null = null;
  try {
    fileRaw = await readImpl(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push(`${filePath}: could not be read`);
    }
  }
  if (fileRaw) {
    const parsed = parseMcpConfig(fileRaw, filePath);
    for (const server of parsed.servers) byName.set(server.name, server);
    errors.push(...parsed.errors);
    sources.push(filePath);
  }

  const envRaw = env.LITT_MCP_SERVERS;
  if (envRaw && envRaw.trim()) {
    const parsed = parseMcpConfig(envRaw, "LITT_MCP_SERVERS");
    for (const server of parsed.servers) byName.set(server.name, server);
    errors.push(...parsed.errors);
    sources.push("LITT_MCP_SERVERS");
  }

  return { servers: [...byName.values()], errors, sources };
}

/** Cheap, synchronous check used by diagnostics (no file read). */
export function mcpConfiguredInEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LITT_MCP_SERVERS;
  return !!raw && raw.trim().length > 0;
}
