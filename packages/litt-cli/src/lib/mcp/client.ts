/**
 * Minimal MCP (Model Context Protocol) stdio client.
 *
 * No third-party SDK and no new dependency: MCP over stdio is newline
 * delimited JSON-RPC 2.0, so a few hundred lines cover what the CLI needs —
 * initialize, tools/list (paginated), tools/call, cancellation, timeouts and
 * a bounded, sanitised view of server stderr.
 *
 * Safety rules enforced here:
 *   - The child never inherits credential-shaped env vars (tokens, API keys,
 *     passwords, secrets) unless the server config explicitly asks for them.
 *   - Every request has a bounded timeout; every tool call can be cancelled
 *     via AbortSignal (which also sends notifications/cancelled).
 *   - stdout frames are size-capped, and non-JSON stdout lines are ignored but
 *     counted instead of crashing the session.
 *   - Errors carry a short code and a bounded message; raw server output is
 *     only exposed through `stderrTail()` for diagnostics.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "./config.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_LIST_PAGES = 5;
const MAX_MESSAGE_CHARS = 20_000;
const MAX_STDERR_CHARS = 4_000;

export type McpErrorCode =
  | "spawn_failed"
  | "server_exited"
  | "protocol_error"
  | "timeout"
  | "cancelled"
  | "tool_error"
  | "not_connected";

export class McpError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpError";
  }
}

export interface McpRemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** True only when the server explicitly annotates the tool read-only. */
  readOnly: boolean;
}

export interface McpInitializeResult {
  protocolVersion: string;
  serverName: string;
  serverVersion: string;
  capabilities: Record<string, unknown>;
}

export interface McpToolCallOutcome {
  ok: boolean;
  text: string;
  /** Structured content when the server provided it. */
  structured?: unknown;
  isError: boolean;
}

export interface McpClientOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: replace child_process.spawn. */
  spawnImpl?: typeof spawn;
  /** Optional sink for sanitised stderr lines. */
  onStderr?: (line: string) => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

const SENSITIVE_ENV_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)/i;

/**
 * Build the environment for an MCP child process.
 *
 * Credential-shaped variables are dropped so an arbitrary (possibly
 * third-party) MCP server cannot read LiTT's session token or a provider key
 * out of the inherited environment. A server that genuinely needs one must
 * list it in its own `env` config, which is an explicit, visible choice.
 */
export function sanitizeMcpChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  // `{}` is a valid empty environment. The cast is required only because
  // Next.js declares NODE_ENV as a required ProcessEnv member, and the repo
  // root typecheck compiles this Node-only file with those ambient types.
  const cleaned = {} as NodeJS.ProcessEnv;
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_RE.test(key)) continue;
    cleaned[key] = value;
  }
  return { ...cleaned, ...extra };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Extract a short, bounded error message from a JSON-RPC error or result. */
function errorMessage(error: unknown, fallback: string): string {
  const record = asRecord(error);
  if (record) {
    const message = typeof record.message === "string" ? record.message : "";
    const code = typeof record.code === "number" ? record.code : undefined;
    if (message) return `${message}${code !== undefined ? ` (code ${code})` : ""}`.slice(0, 400);
  }
  if (typeof error === "string" && error.trim()) return error.trim().slice(0, 400);
  return fallback;
}

export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private ignoredStdoutLines = 0;
  private connected = false;
  private closed = false;
  private exitError: McpError | null = null;
  private initialized: McpInitializeResult | null = null;
  private readonly options: McpClientOptions;

  constructor(
    readonly config: McpServerConfig,
    options: McpClientOptions = {},
  ) {
    this.options = options;
  }

  get isConnected(): boolean {
    return this.connected && !this.closed;
  }

  /** Sanitised tail of server stderr (bounded, never contains our env). */
  stderrTail(): string {
    return this.stderrBuffer.slice(-MAX_STDERR_CHARS);
  }

  /** Number of stdout lines ignored because they were not JSON-RPC frames. */
  get ignoredStdoutCount(): number {
    return this.ignoredStdoutLines;
  }

  async connect(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.initialized) return this.initialized;
    if (this.closed) throw new McpError("not_connected", "MCP client is closed");

    this.spawnChild();

    const result = await this.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "litt-cli", version: "0.1.0" },
      },
      this.config.timeoutMs,
      signal,
    );

    const record = asRecord(result) ?? {};
    const serverInfo = asRecord(record.serverInfo) ?? {};
    this.initialized = {
      protocolVersion:
        typeof record.protocolVersion === "string" ? record.protocolVersion : MCP_PROTOCOL_VERSION,
      serverName: typeof serverInfo.name === "string" ? serverInfo.name : this.config.name,
      serverVersion: typeof serverInfo.version === "string" ? serverInfo.version : "unknown",
      capabilities: asRecord(record.capabilities) ?? {},
    };
    this.connected = true;

    // Fire-and-forget per spec; a server that ignores it is not an error.
    this.notify("notifications/initialized", {});
    return this.initialized;
  }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    if (!this.isConnected) await this.connect(signal);

    const tools: McpRemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = asRecord(
        await this.request(
          "tools/list",
          cursor ? { cursor } : {},
          this.config.timeoutMs,
          signal,
        ),
      );
      const list = Array.isArray(result?.tools) ? result.tools : [];
      for (const entry of list) {
        const tool = asRecord(entry);
        if (!tool || typeof tool.name !== "string" || !tool.name) continue;
        const annotations = asRecord(tool.annotations) ?? {};
        tools.push({
          name: tool.name,
          description:
            typeof tool.description === "string" ? tool.description.slice(0, 400) : "",
          inputSchema: asRecord(tool.inputSchema) ?? { type: "object", properties: {} },
          readOnly: annotations.readOnlyHint === true,
        });
      }
      const next = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolCallOutcome> {
    if (!this.isConnected) await this.connect(options.signal);

    const timeoutMs = Math.min(
      options.timeoutMs ?? this.config.timeoutMs,
      this.config.timeoutMs,
    );

    let result: unknown;
    try {
      result = await this.request(
        "tools/call",
        { name, arguments: args },
        timeoutMs,
        options.signal,
      );
    } catch (error) {
      if (error instanceof McpError && error.code === "protocol_error") {
        return { ok: false, text: error.message, isError: true };
      }
      throw error;
    }

    const record = asRecord(result) ?? {};
    const content = Array.isArray(record.content) ? record.content : [];
    const parts: string[] = [];
    for (const item of content) {
      const entry = asRecord(item);
      if (!entry) continue;
      if (entry.type === "text" && typeof entry.text === "string") parts.push(entry.text);
      else if (entry.type === "resource" && typeof entry.uri === "string") parts.push(`[resource ${entry.uri}]`);
      else if (typeof entry.type === "string") parts.push(`[${entry.type} content]`);
    }

    let text = parts.join("\n").trim();
    if (!text && record.structuredContent !== undefined) {
      text = JSON.stringify(record.structuredContent).slice(0, MAX_MESSAGE_CHARS);
    }

    const isError = record.isError === true;
    return {
      ok: !isError,
      text: (text || (isError ? "Tool reported an error." : "Tool returned no text content.")).slice(
        0,
        MAX_MESSAGE_CHARS,
      ),
      ...(record.structuredContent !== undefined ? { structured: record.structuredContent } : {}),
      isError,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;

    const exited = new McpError("not_connected", "MCP server closed");
    for (const [, pending] of this.pending) {
      pending.cleanup();
      pending.reject(exited);
    }
    this.pending.clear();

    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      const done = (): void => resolve();
      const force = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        done();
      }, 1_500);
      child.once("exit", () => {
        clearTimeout(force);
        done();
      });
      try {
        child.stdin.end();
        child.kill();
      } catch {
        clearTimeout(force);
        done();
      }
    });
  }

  // ─── Internals ──────────────────────────────────────────────────

  private spawnChild(): void {
    const spawnImpl = this.options.spawnImpl ?? spawn;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnImpl(this.config.command, this.config.args, {
        cwd: this.config.cwd ?? process.cwd(),
        env: sanitizeMcpChildEnv(this.options.env ?? process.env, this.config.env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new McpError(
        "spawn_failed",
        `Could not start MCP server "${this.config.name}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    this.child = child;

    child.on("error", (error) => {
      this.failAll(
        new McpError(
          "spawn_failed",
          `MCP server "${this.config.name}" failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-MAX_STDERR_CHARS);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim()) this.options.onStderr?.(line.trim().slice(0, 400));
      }
    });

    child.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      this.connected = false;
      const error = new McpError("server_exited", `MCP server "${this.config.name}" exited (${detail}).`);
      this.exitError = error;
      this.failAll(error);
    });

    try {
      child.stdin.on("error", () => {
        /* EPIPE when the server dies mid-write — surfaced via exit. */
      });
    } catch {
      /* ignore */
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_FRAME_BYTES) {
      this.stdoutBuffer = "";
      this.failAll(new McpError("protocol_error", `MCP server "${this.config.name}" exceeded the response size limit.`));
      return;
    }

    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      const record = asRecord(parsed);
      if (!record || record.jsonrpc !== "2.0") {
        this.ignoredStdoutLines += 1;
        return;
      }
      message = record;
    } catch {
      // Servers that print banners/logs to stdout are common; the spec says
      // stdout is protocol only, but dropping the line beats killing the run.
      this.ignoredStdoutLines += 1;
      return;
    }

    if (typeof message.method === "string") {
      // Server-initiated request/notification. We only answer ping.
      if (message.method === "ping" && message.id !== undefined) {
        this.writeFrame({ jsonrpc: "2.0", id: message.id, result: {} });
      }
      return;
    }

    const id = typeof message.id === "number" ? message.id : Number(message.id);
    if (!Number.isFinite(id)) return;
    const pending = this.pending.get(id);
    if (!pending) return;

    this.pending.delete(id);
    pending.cleanup();

    if (message.error !== undefined) {
      pending.reject(
        new McpError("protocol_error", errorMessage(message.error, "MCP request failed.")),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new McpError("not_connected", "MCP client is closed"));
    }
    if (this.exitError && !this.child) {
      return Promise.reject(this.exitError);
    }
    if (signal?.aborted) {
      return Promise.reject(new McpError("cancelled", "MCP request cancelled."));
    }

    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new McpError("timeout", `MCP request ${method} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      const onAbort = (): void => {
        this.pending.delete(id);
        cleanup();
        this.notify("notifications/cancelled", { requestId: id, reason: "cancelled" });
        reject(new McpError("cancelled", `MCP request ${method} cancelled.`));
      };

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, cleanup });

      const written = this.writeFrame({ jsonrpc: "2.0", id, method, params });
      if (!written) {
        this.pending.delete(id);
        cleanup();
        reject(
          this.exitError ?? new McpError("server_exited", `MCP server "${this.config.name}" is not running.`),
        );
      }
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: "2.0", method, params });
  }

  private writeFrame(frame: Record<string, unknown>): boolean {
    const child = this.child;
    if (!child || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private failAll(error: McpError): void {
    for (const [, pending] of this.pending) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }
}
