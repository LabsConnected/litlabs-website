import { describe, it, expect, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry, type ToolContext } from "@litt/agent-core";
import { McpError, McpStdioClient, sanitizeMcpChildEnv } from "../lib/mcp/client.js";
import { loadMcpConfig, parseMcpConfig } from "../lib/mcp/config.js";
import { registerMcpTools } from "../lib/mcp/register.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-echo-server.mjs", import.meta.url));

const server = (name = "fixture", timeoutMs = 5_000) => ({
  name,
  command: process.execPath,
  args: [FIXTURE],
  timeoutMs,
});

const ctx = {} as unknown as ToolContext;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describe("MCP config", () => {
  it("accepts the mcpServers object form and a bare array", () => {
    const objectForm = parseMcpConfig(
      JSON.stringify({ mcpServers: { fixture: { command: "node", args: ["srv.js"] } } }),
    );
    expect(objectForm.errors).toEqual([]);
    expect(objectForm.servers).toHaveLength(1);
    expect(objectForm.servers[0]?.name).toBe("fixture");
    expect(objectForm.servers[0]?.timeoutMs).toBe(20_000);

    const arrayForm = parseMcpConfig(
      JSON.stringify([{ name: "a", command: "node" }, { name: "b", command: "deno" }]),
    );
    expect(arrayForm.errors).toEqual([]);
    expect(arrayForm.servers.map((s) => s.name)).toEqual(["a", "b"]);
  });

  it("rejects bad entries without ever echoing env values", () => {
    const parsed = parseMcpConfig(
      JSON.stringify([
        { name: "bad name!", command: "node", env: { API_KEY: "super-secret-value" } },
        { name: "ok", command: "node", env: { API_KEY: 42 } },
        { command: "node" },
      ]),
    );
    expect(parsed.servers).toEqual([]);
    expect(parsed.errors.length).toBe(3);
    expect(parsed.errors.join(" ")).not.toContain("super-secret-value");
  });

  it("lets LITT_MCP_SERVERS override a file entry of the same name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "litt-mcp-cfg-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const filePath = join(dir, "mcp.json");
    await writeFile(
      filePath,
      JSON.stringify({ mcpServers: { fixture: { command: "node", args: ["from-file.js"] } } }),
    );
    const loaded = await loadMcpConfig({
      filePath,
      env: { LITT_MCP_SERVERS: JSON.stringify([{ name: "fixture", command: "deno" }]) },
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.servers).toHaveLength(1);
    expect(loaded.servers[0]?.command).toBe("deno");
    expect(loaded.sources).toContain("LITT_MCP_SERVERS");
  });
});

describe("MCP child environment", () => {
  it("strips credential-shaped vars but keeps PATH and honours explicit overrides", () => {
    const env = sanitizeMcpChildEnv(
      {
        PATH: "/usr/bin",
        LITT_CLERK_TOKEN: "leak-me",
        OPENAI_API_KEY: "sk-leak",
        GITHUB_TOKEN: "gh-leak",
        NORMAL_VAR: "visible",
      },
      { EXPLICIT_SECRET: "given-on-purpose" },
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.NORMAL_VAR).toBe("visible");
    expect(env.LITT_CLERK_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.EXPLICIT_SECRET).toBe("given-on-purpose");
  });
});

describe("MCP stdio client (real fixture server)", () => {
  it("initializes, paginates tools/list and ignores non-JSON stdout banners", async () => {
    const client = new McpStdioClient(server());
    cleanups.push(() => client.close());
    const info = await client.connect();
    expect(info.serverName).toBe("fixture");
    expect(info.serverVersion).toBe("1.2.3");

    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "fail", "slow", "env_probe"]);
    expect(tools.find((t) => t.name === "echo")?.readOnly).toBe(true);
    expect(client.ignoredStdoutCount).toBeGreaterThan(0);
  });

  it("calls a tool and returns its text content", async () => {
    const client = new McpStdioClient(server());
    cleanups.push(() => client.close());
    const outcome = await client.callTool("echo", { text: "hello" });
    expect(outcome).toEqual({ ok: true, text: "echo:hello", isError: false });
  });

  it("surfaces a tool-reported error as ok:false rather than throwing", async () => {
    const client = new McpStdioClient(server());
    cleanups.push(() => client.close());
    const outcome = await client.callTool("fail", {});
    expect(outcome.ok).toBe(false);
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain("failed on purpose");
  });

  it("times out a hung request instead of hanging the CLI", async () => {
    const client = new McpStdioClient(server("fixture", 5_000));
    cleanups.push(() => client.close());
    const started = Date.now();
    await expect(client.callTool("slow", {}, { timeoutMs: 300 })).rejects.toMatchObject({
      code: "timeout",
    });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("cancels an in-flight request via AbortSignal", async () => {
    const client = new McpStdioClient(server("fixture", 5_000));
    cleanups.push(() => client.close());
    const controller = new AbortController();
    const pending = client.callTool("slow", {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toBeInstanceOf(McpError);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("reports a failed spawn instead of throwing from registration", async () => {
    const client = new McpStdioClient({
      name: "missing",
      command: join(tmpdir(), "litt-definitely-not-a-binary"),
      args: [],
      timeoutMs: 2_000,
    });
    cleanups.push(() => client.close());
    await expect(client.connect()).rejects.toMatchObject({ code: "spawn_failed" });
  });
});

describe("MCP tool registration", () => {
  it("registers remote tools into the real ToolRegistry and executes them", async () => {
    const registry = new ToolRegistry({}, { includeDefaults: false });
    const report = await registerMcpTools(registry, {
      env: { LITT_MCP_SERVERS: JSON.stringify([server()]) },
      filePath: join(tmpdir(), "litt-mcp-does-not-exist.json"),
    });
    cleanups.push(() => report.dispose());

    expect(report.configErrors).toEqual([]);
    expect(report.servers[0]).toMatchObject({ name: "fixture", connected: true });
    expect(report.toolCount).toBe(4);
    expect(report.degraded).toBe(false);

    const echoEntry = registry.get("mcp.fixture_echo");
    expect(echoEntry?.definition.readOnly).toBe(true);
    expect(echoEntry?.definition.name).toBe("fixture:echo");

    const result = await registry.execute("mcp.fixture_echo", ctx, { text: "through-registry" });
    expect(result.status).toBe("success");
    expect(result.message).toBe("echo:through-registry");
    expect(result.data).toMatchObject({ server: "fixture", tool: "echo" });

    const failed = await registry.execute("mcp.fixture_fail", ctx, {});
    expect(failed.status).toBe("failed");
    expect(failed.success).toBe(false);
  });

  it("never inherits LiTT/provider credentials into the child server", async () => {
    const registry = new ToolRegistry({}, { includeDefaults: false });
    const report = await registerMcpTools(registry, {
      env: {
        LITT_MCP_SERVERS: JSON.stringify([server()]),
        LITT_CLERK_TOKEN: "must-not-leak",
        OPENAI_API_KEY: "sk-must-not-leak",
        PATH: process.env.PATH ?? "",
      },
      filePath: join(tmpdir(), "litt-mcp-does-not-exist.json"),
    });
    cleanups.push(() => report.dispose());

    const probe = await registry.execute("mcp.fixture_env_probe", ctx, {});
    const payload = JSON.parse(probe.message) as { clerkToken: boolean; openaiKey: boolean; path: boolean };
    expect(payload.clerkToken).toBe(false);
    expect(payload.openaiKey).toBe(false);
    expect(payload.path).toBe(true);
    expect(probe.message).not.toContain("must-not-leak");
  });

  it("isolates a broken server and still registers the healthy one", async () => {
    const registry = new ToolRegistry({}, { includeDefaults: false });
    const report = await registerMcpTools(registry, {
      env: {
        LITT_MCP_SERVERS: JSON.stringify([
          { ...server(), name: "broken", command: join(tmpdir(), "litt-not-a-binary") },
          server(),
        ]),
      },
      filePath: join(tmpdir(), "litt-mcp-does-not-exist.json"),
    });
    cleanups.push(() => report.dispose());

    expect(report.degraded).toBe(true);
    expect(report.servers.find((s) => s.name === "broken")?.connected).toBe(false);
    expect(report.servers.find((s) => s.name === "broken")?.error).toMatch(/spawn_failed|failed/);
    expect(report.servers.find((s) => s.name === "fixture")?.connected).toBe(true);
    expect(registry.get("mcp.fixture_echo")).not.toBeNull();
  });
});
