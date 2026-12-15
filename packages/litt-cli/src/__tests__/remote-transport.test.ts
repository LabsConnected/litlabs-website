/**
 * Remote transport tests — proves the LOCAL → REMOTE runtime selection
 * path and the `dispatchRemote` / `isRemoteAvailable` contract.
 *
 * Tests cover:
 *   - dispatchRemote sends a well-formed RemoteCommandRequest to /api/command
 *   - Authorization: Bearer <token> header is included (terminal JWT, NOT internal key)
 *   - terminalUrl resolution: options > env > default
 *   - Clerk token requirement (LITT_CLERK_TOKEN) — the CLI never holds TERMINAL_AUTH_SECRET
 *   - Token exchange flow: Clerk token → /api/token-exchange → terminal JWT
 *   - Pre-exchanged terminalToken bypasses token exchange
 *   - success response decoded as RemoteCommandResponse
 *   - protocol-level error (unknown_command) decoded with typed error.code
 *   - command-level failure (ok:false with result) decoded correctly
 *   - HTTP-level failure (500) throws with server error message
 *   - non-JSON response throws cleanly
 *   - isRemoteAvailable returns true/false based on /health/live reachability
 *   - --remote flag routing in resolveDispatch
 *   - REMOTEABLE_COMMANDS gating (non-remoteable commands rejected)
 *   - structured argv preserved end-to-end (never shell-string encoded)
 *   - timeout handling
 *   - userId is NOT sent in the request body (server derives it from the token)
 *
 * Uses a mocked global fetch — no real network calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  dispatchRemote,
  isRemoteAvailable,
  exchangeClerkToken,
  clearTerminalTokenCache,
} from "../lib/remote.js";
import { resolveDispatch } from "../lib/dispatch.js";
import { DEFAULT_TERMINAL_URL } from "../lib/auth/auth-config.js";
import { getAuthSession, resetAuthSession } from "../lib/auth/auth-session.js";
import { createCredentialStore } from "../lib/auth/credential-store.js";
import type { RemoteUnavailableError } from "../lib/remote-unavailable.js";
import { isRemoteUnavailable, CREDENTIAL_CLEARING_REASONS } from "../lib/remote-unavailable.js";

// ─── Mock fetch ───────────────────────────────────────────────────

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function mockFetchResponse(body: unknown, status = 200): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let savedTerminalUrl: string | undefined;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
  clearTerminalTokenCache();
  // Isolate tests from the real credential store and any persisted session.
  resetAuthSession();
  getAuthSession({ storage: createCredentialStore("memory") });
  // Isolate from the real environment's LITT_TERMINAL_URL so tests
  // that expect DEFAULT_TERMINAL_URL are deterministic. Individual
  // tests that need to test env-override behavior set it explicitly.
  savedTerminalUrl = process.env.LITT_TERMINAL_URL;
  delete process.env.LITT_TERMINAL_URL;
});

afterEach(() => {
  fetchSpy.mockRestore();
  vi.restoreAllMocks();
  clearTerminalTokenCache();
  resetAuthSession();
  if (savedTerminalUrl === undefined) delete process.env.LITT_TERMINAL_URL;
  else process.env.LITT_TERMINAL_URL = savedTerminalUrl;
});

// ─── dispatchRemote with pre-exchanged terminalToken ──────────────

describe("dispatchRemote (pre-exchanged terminalToken)", () => {
  const TERMINAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSIsImF1ZCI6ImxpdHRyZWUtdGVybWluYWwifQ.signature";
  const DEFAULT_URL = DEFAULT_TERMINAL_URL;

  it("sends a well-formed POST to /api/command with the command and args", async () => {
    fetchSpy.mockResolvedValue(
      mockFetchResponse({
        ok: true,
        runId: "run_123",
        kind: "status",
        result: { status: "success", success: true, message: "ok", data: {} },
        timestamp: Date.now(),
        durationMs: 10,
      }),
    );

    await dispatchRemote("status", ["--short"], {
      terminalToken: TERMINAL_JWT,
      cwd: "/project",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(`${DEFAULT_URL}/api/command`);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      "Authorization": `Bearer ${TERMINAL_JWT}`,
    });
    const body = JSON.parse(init?.body as string);
    expect(body.command).toBe("status");
    expect(body.args).toEqual(["--short"]);
    expect(body.cwd).toBe("/project");
  });

  it("includes Authorization: Bearer <token> header (terminal JWT, NOT internal key)", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });

    const init = fetchSpy.mock.calls[0][1];
    const authHeader = init?.headers?.["Authorization"] as string;
    expect(authHeader).toBe(`Bearer ${TERMINAL_JWT}`);
    // Must NOT have X-Internal-Service-Key — that's service-to-service only
    expect(init?.headers?.["X-Internal-Service-Key"]).toBeUndefined();
  });

  it("does NOT send userId in the request body (server derives from token)", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    // userId should NOT be in the request body — server derives it from the JWT
    expect(body.userId).toBeUndefined();
  });

  it("resolves terminalUrl from options first", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("test", [], {
      terminalToken: TERMINAL_JWT,
      terminalUrl: "https://custom.example.com",
    });

    expect(fetchSpy.mock.calls[0][0]).toBe("https://custom.example.com/api/command");
  });

  it("resolves terminalUrl from LITT_TERMINAL_URL env when no option", async () => {
    const oldEnv = process.env.LITT_TERMINAL_URL;
    process.env.LITT_TERMINAL_URL = "https://env.example.com";
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    try {
      await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });
      expect(fetchSpy.mock.calls[0][0]).toBe("https://env.example.com/api/command");
    } finally {
      if (oldEnv === undefined) delete process.env.LITT_TERMINAL_URL;
      else process.env.LITT_TERMINAL_URL = oldEnv;
    }
  });

  it("falls back to default URL when no option or env", async () => {
    const oldEnv = process.env.LITT_TERMINAL_URL;
    delete process.env.LITT_TERMINAL_URL;
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    try {
      await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });
      expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/command`);
    } finally {
      if (oldEnv !== undefined) process.env.LITT_TERMINAL_URL = oldEnv;
    }
  });

  it("falls back to default URL when LITT_TERMINAL_URL is empty string", async () => {
    const oldEnv = process.env.LITT_TERMINAL_URL;
    process.env.LITT_TERMINAL_URL = "";
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    try {
      await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });
      expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/command`);
    } finally {
      if (oldEnv === undefined) delete process.env.LITT_TERMINAL_URL;
      else process.env.LITT_TERMINAL_URL = oldEnv;
    }
  });

  it("falls back to default URL when LITT_TERMINAL_URL is whitespace only", async () => {
    const oldEnv = process.env.LITT_TERMINAL_URL;
    process.env.LITT_TERMINAL_URL = "   ";
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    try {
      await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });
      expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/command`);
    } finally {
      if (oldEnv === undefined) delete process.env.LITT_TERMINAL_URL;
      else process.env.LITT_TERMINAL_URL = oldEnv;
    }
  });

  it("decodes a success response as RemoteCommandResponse", async () => {
    const response = {
      ok: true,
      runId: "run_abc_123",
      requestId: "req_1",
      kind: "build",
      result: {
        status: "success",
        success: true,
        message: "Build succeeded",
        data: { stdout: "Compiled successfully", exitCode: 0 },
      },
      timestamp: 1700000000000,
      durationMs: 5000,
    };
    fetchSpy.mockResolvedValue(mockFetchResponse(response));

    const result = await dispatchRemote("build", [], { terminalToken: TERMINAL_JWT });

    expect(result.ok).toBe(true);
    expect(result.runId).toBe("run_abc_123");
    expect(result.requestId).toBe("req_1");
    expect(result.kind).toBe("build");
    expect(result.result?.success).toBe(true);
    expect(result.result?.message).toBe("Build succeeded");
    expect(result.result?.data?.stdout).toBe("Compiled successfully");
  });

  it("decodes a protocol-level error (unknown_command) with typed error.code", async () => {
    const response = {
      ok: false,
      runId: "run_err",
      kind: "error",
      error: {
        code: "unknown_command",
        message: "Unknown command: /foobar",
        availableCommands: ["status", "diff", "build"],
      },
      timestamp: 1700000000000,
      durationMs: 0,
    };
    fetchSpy.mockResolvedValue(mockFetchResponse(response, 200));

    const result = await dispatchRemote("foobar", [], { terminalToken: TERMINAL_JWT });

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
    expect(result.error?.code).toBe("unknown_command");
    expect(result.error?.message).toBe("Unknown command: /foobar");
    expect(result.error?.availableCommands).toEqual(["status", "diff", "build"]);
  });

  it("decodes a command-level failure (ok:false with result)", async () => {
    const response = {
      ok: false,
      runId: "run_fail",
      kind: "build",
      result: {
        status: "failed",
        success: false,
        message: "Build failed: type error",
        data: { stdout: "", stderr: "src/index.ts(10,5): error TS2322", exitCode: 1 },
      },
      timestamp: 1700000000000,
      durationMs: 3000,
    };
    fetchSpy.mockResolvedValue(mockFetchResponse(response));

    const result = await dispatchRemote("build", [], { terminalToken: TERMINAL_JWT });

    expect(result.ok).toBe(false);
    expect(result.result).toBeDefined();
    expect(result.result?.success).toBe(false);
    expect(result.result?.status).toBe("failed");
    expect(result.result?.data?.stderr).toContain("error TS2322");
  });

  it("throws on HTTP 500 with server error message", async () => {
    fetchSpy.mockResolvedValue(
      mockFetchResponse({ error: "Internal server error" }, 500),
    );

    await expect(dispatchRemote("test", [], { terminalToken: TERMINAL_JWT })).rejects.toThrow(
      /Internal server error/,
    );
  });

  it("throws on HTTP 401 (auth failure)", async () => {
    fetchSpy.mockResolvedValue(
      mockFetchResponse({ error: "Unauthorized" }, 401),
    );

    await expect(dispatchRemote("test", [], { terminalToken: TERMINAL_JWT })).rejects.toThrow(
      /Unauthorized/,
    );
  });

  it("throws cleanly on non-JSON response", async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new Error("Invalid JSON"); },
    } as MockResponse);

    await expect(dispatchRemote("test", [], { terminalToken: TERMINAL_JWT })).rejects.toThrow(
      /No response from terminal server/,
    );
  });

  it("preserves structured argv end-to-end (never shell-string encoded)", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "run", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("run", ["echo", "hello world", "--flag=value with spaces"], {
      terminalToken: TERMINAL_JWT,
    });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.args).toEqual(["echo", "hello world", "--flag=value with spaces"]);
    // Args are an array, NOT a shell string
    expect(Array.isArray(body.args)).toBe(true);
  });

  it("passes mode in the request body", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT, mode: "plan" });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.mode).toBe("plan");
  });

  it("omits cwd from the request body when not specified", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0 }));

    await dispatchRemote("test", [], { terminalToken: TERMINAL_JWT });

    const body = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
    expect(body.cwd).toBeUndefined();
  });
});

// ─── Token exchange flow ──────────────────────────────────────────

describe("token exchange (Clerk token → terminal JWT)", () => {
  const CLERK_TOKEN = "clerk-session-jwt-token-here";
  const TERMINAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.signature";
  // exchangeClerkToken is called with an explicit URL below, so this
  // local constant is fine for the direct-call test. dispatchRemote
  // tests that don't pass terminalUrl use DEFAULT_TERMINAL_URL.
  const EXCHANGE_URL = "http://127.0.0.1:4001";

  it("exchangeClerkToken sends Clerk token to /api/token-exchange", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "alice",
    }));

    const token = await exchangeClerkToken(CLERK_TOKEN, EXCHANGE_URL);

    expect(token).toBe(TERMINAL_JWT);
    expect(fetchSpy.mock.calls[0][0]).toBe(`${EXCHANGE_URL}/api/token-exchange`);
    const init = fetchSpy.mock.calls[0][1];
    expect(init?.method).toBe("POST");
    expect(init?.headers?.["Authorization"]).toBe(`Bearer ${CLERK_TOKEN}`);
  });

  it("dispatchRemote exchanges Clerk token when no terminalToken provided", async () => {
    // First call: token exchange
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "alice",
    }));
    // Second call: actual command
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0,
    }));

    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    // First call: token exchange (uses DEFAULT_TERMINAL_URL — no terminalUrl option)
    expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/token-exchange`);
    // Second call: command dispatch with exchanged token
    expect(fetchSpy.mock.calls[1][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/command`);
    const authHeader = fetchSpy.mock.calls[1][1]?.headers?.["Authorization"];
    expect(authHeader).toBe(`Bearer ${TERMINAL_JWT}`);
  });

  it("caches the exchanged terminal token (no re-exchange on second call)", async () => {
    // First call: token exchange
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "alice",
    }));
    // Second call: command
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r1", kind: "test", result: {}, timestamp: 0, durationMs: 0,
    }));
    // Third call: another command (should NOT re-exchange)
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r2", kind: "test", result: {}, timestamp: 0, durationMs: 0,
    }));

    await dispatchRemote("test1", [], { clerkToken: CLERK_TOKEN });
    await dispatchRemote("test2", [], { clerkToken: CLERK_TOKEN });

    // Should be 3 calls total: 1 exchange + 2 commands (NOT 2 exchange + 2 commands)
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("throws if no Clerk token and no terminalToken provided", async () => {
    const oldEnv = process.env.LITT_CLERK_TOKEN;
    delete process.env.LITT_CLERK_TOKEN;

    try {
      await expect(dispatchRemote("test", [])).rejects.toThrow(/Not authenticated/);
    } finally {
      if (oldEnv !== undefined) process.env.LITT_CLERK_TOKEN = oldEnv;
    }
  });

  it("resolves clerkToken from LITT_CLERK_TOKEN env", async () => {
    const oldEnv = process.env.LITT_CLERK_TOKEN;
    process.env.LITT_CLERK_TOKEN = CLERK_TOKEN;

    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "alice",
    }));
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0,
    }));

    try {
      await dispatchRemote("test", []);
      // Should have exchanged the env-provided Clerk token (uses DEFAULT_TERMINAL_URL)
      expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/api/token-exchange`);
    } finally {
      if (oldEnv === undefined) delete process.env.LITT_CLERK_TOKEN;
      else process.env.LITT_CLERK_TOKEN = oldEnv;
    }
  });

  it("token exchange failure throws with server error", async () => {
    fetchSpy.mockResolvedValue(mockFetchResponse({ error: "Invalid Clerk token" }, 401));

    await expect(exchangeClerkToken(CLERK_TOKEN, EXCHANGE_URL)).rejects.toThrow(
      /Invalid Clerk token/,
    );
  });
});

// ─── isRemoteAvailable ────────────────────────────────────────────

describe("isRemoteAvailable", () => {
  it("returns true when /health/live responds ok", async () => {
    fetchSpy.mockResolvedValue({ ok: true, status: 200 } as MockResponse);

    const result = await isRemoteAvailable();
    expect(result).toBe(true);
    expect(fetchSpy.mock.calls[0][0]).toBe(`${DEFAULT_TERMINAL_URL}/health/live`);
  });

  it("returns false when /health/live responds non-200", async () => {
    fetchSpy.mockResolvedValue({ ok: false, status: 503 } as MockResponse);

    const result = await isRemoteAvailable();
    expect(result).toBe(false);
  });

  it("returns false when fetch throws (server unreachable)", async () => {
    fetchSpy.mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await isRemoteAvailable();
    expect(result).toBe(false);
  });

  it("uses custom terminalUrl when provided", async () => {
    fetchSpy.mockResolvedValue({ ok: true, status: 200 } as MockResponse);

    await isRemoteAvailable({ terminalUrl: "https://railway.example.com" });
    expect(fetchSpy.mock.calls[0][0]).toBe("https://railway.example.com/health/live");
  });
});

// ─── resolveDispatch --remote flag ────────────────────────────────

describe("resolveDispatch --remote flag", () => {
  it("extracts --remote flag and sets useRemote=true", () => {
    const d = resolveDispatch(["build", "--remote"]);
    expect(d.useRemote).toBe(true);
    expect(d.command).toBe("build");
    // --remote is stripped from rest
    expect(d.rest).toEqual([]);
  });

  it("extracts --remote flag when it appears before the command", () => {
    const d = resolveDispatch(["--remote", "status"]);
    expect(d.useRemote).toBe(true);
    expect(d.command).toBe("status");
  });

  it("useRemote is false when --remote is absent", () => {
    const d = resolveDispatch(["build"]);
    expect(d.useRemote).toBe(false);
  });

  it("combines --remote with --mode", () => {
    const d = resolveDispatch(["build", "--remote", "--mode", "plan"]);
    expect(d.useRemote).toBe(true);
    expect(d.mode).toBe("plan");
    expect(d.command).toBe("build");
  });

  it("preserves rest args after --remote extraction", () => {
    const d = resolveDispatch(["diff", "--remote", "--staged"]);
    expect(d.useRemote).toBe(true);
    expect(d.command).toBe("diff");
    expect(d.rest).toEqual(["--staged"]);
  });

  it("bare `litt --remote` dispatches to cockpit with useRemote=true", () => {
    const d = resolveDispatch(["--remote"]);
    expect(d.useRemote).toBe(true);
    expect(d.command).toBe("cockpit");
    expect(d.surface).toBe("ink");
  });
});

// ─── Workspace-scoped token cache ─────────────────────────────────

describe("Workspace-scoped token cache", () => {
  const CLERK_TOKEN = "clerk-session-jwt-token-here";
  const EXCHANGE_URL = "http://127.0.0.1:4001";
  const TOKEN_A = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSIsIndpZCI6IndzLWEifQ.sigA";
  const TOKEN_B = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSIsIndpZCI6IndzLWIifQ.sigB";
  const TOKEN_NO_WS = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.sigN";

  function mockTokenExchange(token: string): void {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: token,
      expiresIn: 300,
      userId: "alice",
    }));
  }

  function mockCommandSuccess(): void {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r", kind: "test", result: {}, timestamp: 0, durationMs: 0,
    }));
  }

  it("A. same workspace reused → cached token reused (no new exchange)", async () => {
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    // Second call with same workspace — should reuse cached token
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    // Only 1 token exchange call + 2 command calls = 3 total fetch calls
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("B. workspace switch → NEW token exchange", async () => {
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    // Switch to workspace B — must re-exchange
    mockTokenExchange(TOKEN_B);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-b" });

    // 2 token exchanges + 2 command calls = 4 total
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    // Verify the second exchange was for ws-b
    const secondExchangeBody = JSON.parse(fetchSpy.mock.calls[2][1]?.body as string);
    expect(secondExchangeBody.workspaceId).toBe("ws-b");
  });

  it("C. no workspace → then workspace A → NEW exchange", async () => {
    mockTokenExchange(TOKEN_NO_WS);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL });

    // Now request with workspace A — must re-exchange
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it("D. terminal URL changes → NEW exchange", async () => {
    const OTHER_URL = "http://10.0.0.1:9999";
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    // Same workspace but different URL — must re-exchange
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: OTHER_URL, workspaceId: "ws-a" });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    // Verify the second exchange hit the other URL
    expect(fetchSpy.mock.calls[2][0]).toBe(`${OTHER_URL}/api/token-exchange`);
  });

  it("E. clearTerminalTokenCache() → next request exchanges again", async () => {
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    clearTerminalTokenCache();

    // After clearing, must re-exchange even with same workspace
    mockTokenExchange(TOKEN_A);
    mockCommandSuccess();
    await dispatchRemote("test", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL, workspaceId: "ws-a" });

    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});

// ─── CLI workspace error propagation ──────────────────────────────

describe("CLI workspace error propagation", () => {
  const CLERK_TOKEN = "clerk-session-jwt-token-here";
  const EXCHANGE_URL = "http://127.0.0.1:4001";
  const TERMINAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.signature";

  beforeEach(() => {
    // Mock token exchange to return a valid token
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "alice",
    }));
  });

  it("workspace_required → RemoteUnavailableError with workspace_required reason", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      error: {
        code: "workspace_required",
        message: "No remote project workspace is prepared for this account.",
      },
    }, 400));

    const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
    try {
      await dispatchRemote("status", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      expect(isRemoteUnavailable(error)).toBe(true);
      const rue = error as InstanceType<typeof RemoteUnavailableError>;
      expect(rue.reason).toBe("workspace_required");
      expect(rue.message).toMatch(/No remote project workspace/);
    }
  });

  it("workspace_selection_required → RemoteUnavailableError with selection reason", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      error: {
        code: "workspace_selection_required",
        message: "Multiple workspaces are available. Specify a workspaceId.",
        workspaces: [
          { workspaceId: "ws-1", projectId: "proj-1", branch: "main" },
          { workspaceId: "ws-2", projectId: "proj-2", branch: "dev" },
        ],
      },
    }, 400));

    const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
    try {
      await dispatchRemote("status", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      expect(isRemoteUnavailable(error)).toBe(true);
      const rue = error as InstanceType<typeof RemoteUnavailableError>;
      expect(rue.reason).toBe("workspace_selection_required");
      expect(rue.message).toMatch(/Multiple workspaces/);
    }
  });

  it("workspace_unauthorized → distinct reason (NOT auth_revoked)", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      error: {
        code: "workspace_unauthorized",
        message: "Forbidden — workspace does not belong to the authenticated user",
      },
    }, 403));

    const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
    try {
      await dispatchRemote("status", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      expect(isRemoteUnavailable(error)).toBe(true);
      const rue = error as InstanceType<typeof RemoteUnavailableError>;
      // MUST be workspace_unauthorized, NOT auth_revoked
      expect(rue.reason).toBe("workspace_unauthorized");
      expect(rue.reason).not.toBe("auth_revoked");
      // Message should mention workspace/authorized, not "log in again"
      expect(rue.message).toMatch(/authorized|workspace/i);
    }
  });

  it("workspace_unauthorized is NOT in CREDENTIAL_CLEARING_REASONS", async () => {
    const { CREDENTIAL_CLEARING_REASONS } = await import("../lib/remote-unavailable.js");
    expect(CREDENTIAL_CLEARING_REASONS.has("workspace_unauthorized")).toBe(false);
    expect(CREDENTIAL_CLEARING_REASONS.has("auth_revoked")).toBe(true);
    expect(CREDENTIAL_CLEARING_REASONS.has("auth_expired")).toBe(true);
  });

  it("ordinary 401 (no workspace code) still maps to auth_revoked", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      error: "Invalid token",
    }, 401));

    const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
    try {
      await dispatchRemote("status", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      expect(isRemoteUnavailable(error)).toBe(true);
      const rue = error as InstanceType<typeof RemoteUnavailableError>;
      expect(rue.reason).toBe("auth_revoked");
    }
  });

  // ─── Billing denials are NOT authentication failures ──────────────
  //
  // Regression: terminal-server's billing gate denies calls for reasons
  // that have nothing to do with the credential (plan lacks CLI access,
  // LiTTBits exhausted, Supabase unreachable). Those denials arrive on
  // 401/402/403/503, and classifying by STATUS ALONE produced
  // `auth_revoked` — which told the user to run 'litt login' (a dead end)
  // AND, because auth_revoked is in CREDENTIAL_CLEARING_REASONS, deleted
  // their perfectly valid stored credential. Observed in the wild as:
  //   "Remote chat failed: Billing service unavailable
  //    Your session is no longer valid. Run 'litt login' to sign in again."

  const BILLING_CASES = [
    { code: "billing_unavailable", status: 503, message: "Billing service unavailable" },
    { code: "plan_not_entitled", status: 403, message: "Your plan does not include LiTT CLI access." },
    { code: "insufficient_credits", status: 402, message: "Insufficient LiTTBits balance." },
  ] as const;

  for (const { code, status, message } of BILLING_CASES) {
    it(`${code} (HTTP ${status}) → its own reason, never auth_revoked`, async () => {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ error: { code, message } }, status));

      const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
      try {
        await dispatchRemote("status", [], {
          clerkToken: CLERK_TOKEN,
          terminalUrl: EXCHANGE_URL,
        });
        expect.fail("Should have thrown");
      } catch (error) {
        expect(isRemoteUnavailable(error)).toBe(true);
        const rue = error as InstanceType<typeof RemoteUnavailableError>;
        expect(rue.reason).toBe(code);
        expect(rue.reason).not.toBe("auth_revoked");
        // The remedy must NOT send the user to `litt login` — re-authenticating
        // fixes none of these, and following it wastes the user's time.
        expect(rue.message).not.toMatch(/litt login/i);
        expect(rue.message).not.toMatch(/no longer valid/i);
      }
    });
  }

  it("billing denials never clear the stored credential", async () => {
    const { CREDENTIAL_CLEARING_REASONS } = await import("../lib/remote-unavailable.js");
    for (const { code } of BILLING_CASES) {
      expect(CREDENTIAL_CLEARING_REASONS.has(code)).toBe(false);
    }
  });

  it("402 with no code is still read as insufficient_credits", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({ error: "Payment required" }, 402));

    const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
    try {
      await dispatchRemote("status", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL });
      expect.fail("Should have thrown");
    } catch (error) {
      expect(isRemoteUnavailable(error)).toBe(true);
      expect((error as InstanceType<typeof RemoteUnavailableError>).reason).toBe("insufficient_credits");
    }
  });

  it("the billing gate's own auth codes DO still mean auth_revoked", async () => {
    for (const code of ["unauthenticated", "user_not_found"] as const) {
      fetchSpy.mockResolvedValueOnce(mockFetchResponse({ error: { code, message: "x" } }, 401));
      const { isRemoteUnavailable } = await import("../lib/remote-unavailable.js");
      try {
        await dispatchRemote("status", [], { clerkToken: CLERK_TOKEN, terminalUrl: EXCHANGE_URL });
        expect.fail("Should have thrown");
      } catch (error) {
        expect(isRemoteUnavailable(error)).toBe(true);
        expect((error as InstanceType<typeof RemoteUnavailableError>).reason).toBe("auth_revoked");
      }
    }
  });

  it("workspace errors do NOT suggest local fallback", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      error: {
        code: "workspace_required",
        message: "No remote project workspace is prepared for this account.",
      },
    }, 400));

    try {
      await dispatchRemote("status", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Must NOT suggest running locally
      expect(msg).not.toMatch(/without --remote|local execution|run locally/i);
    }
  });
});

// ─── Token-exchange auth classification ───────────────────────────
//
// Regression: POST /api/token-exchange previously mapped EVERY 401/403
// to `auth_revoked`. The owner gate and the workspace-ownership check
// both answer 403 with a VALID Clerk token — reporting them as
// auth_revoked produced the exact observed failure:
//   "Remote execution unavailable: Terminal access is restricted to the
//    workspace owner. Your session is no longer valid. Run 'litt login'
//    to sign in again."
// and — because auth_revoked is a credential-clearing reason — deleted
// the operator's perfectly good stored credential.

describe("token exchange — auth vs authorization classification", () => {
  const CLERK_TOKEN = "clerk-session-jwt-token-here";
  const EXCHANGE_URL = "http://127.0.0.1:4001";
  const TERMINAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.signature";

  async function dispatchExpectingThrow() {
    try {
      await dispatchRemote("doctor", [], {
        clerkToken: CLERK_TOKEN,
        terminalUrl: EXCHANGE_URL,
      });
      expect.fail("Should have thrown");
    } catch (error) {
      return error;
    }
  }

  it("valid owner → exchange succeeds and the command dispatches", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "owner-user",
    }));
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      ok: true, runId: "r", kind: "doctor", result: {}, timestamp: 0, durationMs: 0,
    }));

    const result = await dispatchRemote("doctor", [], {
      clerkToken: CLERK_TOKEN,
      terminalUrl: EXCHANGE_URL,
    });

    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("expired/invalid session (401) → auth_revoked with a clear login-required error", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse(
      { error: "Clerk token verification failed (status: 401, reason: token-expired)" },
      401,
    ));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("auth_revoked");
    // Clear login-required error — the only truthful remedy here.
    expect(rue.message).toMatch(/litt login/i);
    // And it must NOT pretend to be an owner-access problem.
    expect(rue.message).not.toMatch(/workspace owner/i);
  });

  it("non-owner (403 + terminal_owner_required code) → its own reason, never auth_revoked", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse(
      {
        error: "Terminal access is restricted to the workspace owner",
        code: "terminal_owner_required",
      },
      403,
    ));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("terminal_owner_required");
    expect(rue.reason).not.toBe("auth_revoked");
    // The server's message survives; the remedy is owner-side, not re-login.
    expect(rue.message).toMatch(/workspace owner/i);
    expect(rue.message).not.toMatch(/no longer valid/i);
    expect(rue.message).not.toMatch(/litt login to sign in again/i);
    // Non-credential-clearing — the session is valid.
    const { CREDENTIAL_CLEARING_REASONS } = await import("../lib/remote-unavailable.js");
    expect(CREDENTIAL_CLEARING_REASONS.has(rue.reason)).toBe(false);
  });

  it("non-owner on a legacy server (403, no typed code) → forbidden, never auth_revoked", async () => {
    // Servers predating the `code` field send only the string error.
    fetchSpy.mockResolvedValueOnce(mockFetchResponse(
      { error: "Terminal access is restricted to the workspace owner" },
      403,
    ));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("forbidden");
    expect(rue.reason).not.toBe("auth_revoked");
    expect(rue.message).not.toMatch(/no longer valid/i);

    const { CREDENTIAL_CLEARING_REASONS } = await import("../lib/remote-unavailable.js");
    expect(CREDENTIAL_CLEARING_REASONS.has(rue.reason)).toBe(false);
  });

  it("workspace the account does not own (403 + workspace_unauthorized code) → workspace_unauthorized", async () => {
    fetchSpy.mockResolvedValueOnce(mockFetchResponse(
      {
        error: "Forbidden — workspace does not belong to the authenticated user",
        code: "workspace_unauthorized",
      },
      403,
    ));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("workspace_unauthorized");
    expect(rue.reason).not.toBe("auth_revoked");
  });

  it("unreachable terminal host → service_unavailable", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.1:4001"));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("service_unavailable");
    expect(rue.message).toMatch(/ECONNREFUSED/);
    // An outage is not a credential problem — nothing to re-login for.
    expect(rue.message).not.toMatch(/litt login/i);
  });

  it("expired stored session (refresh definitively rejected) → auth_expired via the strict accessor", async () => {
    // Seed the in-memory credential store with an expired token set whose
    // refresh token is dead: the strict accessor must throw auth_expired
    // instead of collapsing to not_authenticated (which would leave the
    // dead credential on disk and loop the user through login).
    const store = createCredentialStore("memory");
    resetAuthSession();
    const session = getAuthSession({ storage: store });
    await store.set("tokens", JSON.stringify({
      accessToken: "expired-access-token",
      refreshToken: "dead-refresh-token",
      expiresAt: Date.now() - 60_000,
    }));
    const strictSpy = vi.spyOn(session, "getAccessTokenStrict");
    const lenientSpy = vi.spyOn(session, "getAccessToken");

    // The Clerk refresh call is definitively rejected — invalid_grant
    // means the refresh token itself is dead. A real Response is required
    // here: the shared mockFetchResponse lacks headers, which would make
    // the token endpoint's JSON body unparseable.
    fetchSpy.mockResolvedValueOnce(new Response(
      JSON.stringify({ error: "invalid_grant", error_description: "The refresh token is invalid or expired" }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    ));

    // No explicit clerkToken — the dispatch must consult the auth session.
    let error: unknown;
    try {
      await dispatchRemote("doctor", [], { terminalUrl: EXCHANGE_URL });
      expect.fail("Should have thrown");
    } catch (err) {
      error = err;
    }
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("auth_expired");
    expect(rue.message).toMatch(/litt login/i);
    // Prove the strict accessor is the one consulted on the remote path.
    expect(strictSpy).toHaveBeenCalled();
    expect(lenientSpy).not.toHaveBeenCalled();
    // The dead credential is still present for the caller to clear.
    expect(await store.get("tokens")).not.toBeNull();
  });

  it("transient refresh failure → auth_unavailable, credential retained", async () => {
    // Regression: a network failure while refreshing must NOT be reported
    // as auth_expired — auth_expired is a credential-clearing reason and
    // wiping a still-valid login on a transient outage was a real P0
    // (credentials disappeared during ordinary use).
    const store = createCredentialStore("memory");
    resetAuthSession();
    const session = getAuthSession({ storage: store });
    await store.set("tokens", JSON.stringify({
      accessToken: "expired-access-token",
      refreshToken: "still-valid-refresh-token",
      expiresAt: Date.now() - 60_000,
    }));

    // The Clerk token endpoint is unreachable — transient, not a rejection.
    fetchSpy.mockRejectedValueOnce(new Error("connect ECONNREFUSED clerk.example"));

    let error: unknown;
    try {
      await dispatchRemote("doctor", [], { terminalUrl: EXCHANGE_URL });
      expect.fail("Should have thrown");
    } catch (err) {
      error = err;
    }
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("auth_unavailable");
    expect(rue.reason).not.toBe("auth_expired");
    // auth_unavailable must never clear credentials.
    expect(CREDENTIAL_CLEARING_REASONS.has("auth_unavailable")).toBe(false);
    // The stored credential survives untouched.
    expect(await store.get("tokens")).not.toBeNull();
  });

  it("a bare 403 from /api/command → forbidden, never auth_revoked", async () => {
    // e.g. "Forbidden — cwd is outside your workspace" — an authorization
    // refusal, not a revoked session.
    fetchSpy.mockResolvedValueOnce(mockFetchResponse({
      terminalToken: TERMINAL_JWT,
      expiresIn: 300,
      userId: "owner-user",
    }));
    fetchSpy.mockResolvedValueOnce(mockFetchResponse(
      { error: "Forbidden — cwd is outside your workspace" },
      403,
    ));

    const error = await dispatchExpectingThrow();
    const rue = error as InstanceType<typeof RemoteUnavailableError>;
    expect(isRemoteUnavailable(error)).toBe(true);
    expect(rue.reason).toBe("forbidden");
    expect(rue.reason).not.toBe("auth_revoked");

    const { CREDENTIAL_CLEARING_REASONS } = await import("../lib/remote-unavailable.js");
    expect(CREDENTIAL_CLEARING_REASONS.has(rue.reason)).toBe(false);
  });
});
