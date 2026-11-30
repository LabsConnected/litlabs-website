/**
 * Item 6 of the 2026-11-29 CLI-unification handoff: "qualify ...
 * network interruption/reconnection."
 *
 * RuntimeClient's reconnect-hardening logic (runtime-client.ts) has
 * three behaviors with NO prior test coverage, found while auditing
 * item 6: server-initiated disconnects triggering a manual exponential
 * backoff reconnect (socket.io's own auto-reconnect does not cover
 * "io server disconnect"), a stale run's late events being dropped
 * once the post-reconnect snapshot says that run is gone, and
 * buffered/delayed pre-reconnect events being rejected until a fresh
 * snapshot lands. These tests exercise the real logic through a mock
 * Socket.IO — no live terminal-server required.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RuntimeClient, type LifecycleEvent } from "../lib/runtime-client.js";
import type { RuntimeState, RuntimeEvent } from "@litt/agent-core";

const mockSocket = {
  connected: false,
  on: vi.fn(),
  emit: vi.fn(),
  connect: vi.fn(() => { mockSocket.connected = true; }),
  disconnect: vi.fn(() => { mockSocket.connected = false; }),
  removeAllListeners: vi.fn(),
};

vi.mock("socket.io-client", () => ({
  io: vi.fn(() => mockSocket),
}));

vi.mock("../lib/auth/auth-session.js", () => ({
  getAuthSession: vi.fn(() => ({
    getAccessToken: vi.fn(async () => null),
    getAccessTokenStrict: vi.fn(async () => null),
  })),
  resetAuthSession: vi.fn(),
}));

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

function makeState(overrides: Partial<RuntimeState> = {}): RuntimeState {
  return {
    phase: "idle",
    project: null,
    branch: null,
    model: null,
    profile: null,
    gitChanges: 0,
    online: true,
    pingMs: 10,
    contextTokens: 0,
    heartbeat: {
      seq: 1,
      lastHeartbeatAt: Date.now(),
      failures: 0,
      maxFailures: 3,
      intervalMs: 15000,
      latencyMs: 5,
    },
    activeCommand: null,
    lastResult: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeEvent(
  type: RuntimeEvent["type"],
  data: Record<string, unknown>,
  runId?: string,
  toolCallId?: string,
  ts?: number,
): RuntimeEvent {
  return { type, ts: ts ?? Date.now(), data, runId, toolCallId };
}

function createClient(): RuntimeClient {
  return new RuntimeClient({
    terminalUrl: "http://127.0.0.1:4001",
    terminalToken: "test-terminal-jwt-token",
  });
}

async function setupClient(): Promise<{
  client: RuntimeClient;
  emit: (event: string, data: unknown) => void;
}> {
  const client = createClient();
  await client.connect();

  const handlers = new Map<string, (data: unknown) => void>();
  mockSocket.on.mock.calls.forEach(([event, handler]) => {
    handlers.set(event, handler);
  });

  return {
    client,
    emit: (event: string, data: unknown) => handlers.get(event)?.(data),
  };
}

describe("RuntimeClient reconnect hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSocket.connected = false;
    mockFetch.mockReset();
    mockFetch.mockRejectedValue(new Error("not reachable in this test"));
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a server-initiated disconnect schedules a manual backoff reconnect (socket.io's own auto-reconnect does not cover this reason)", async () => {
    const { emit } = await setupClient();
    mockSocket.connect.mockClear();

    emit("disconnect", "io server disconnect");
    // Backoff starts at 1000ms (runtime-client.ts's initial backoffMs).
    await vi.advanceTimersByTimeAsync(1100);

    expect(mockSocket.connect).toHaveBeenCalled();
  });

  it("does NOT schedule a manual reconnect for an ordinary client-side disconnect (socket.io already handles it)", async () => {
    const { emit } = await setupClient();
    mockSocket.connect.mockClear();

    emit("disconnect", "transport close");
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockSocket.connect).not.toHaveBeenCalled();
  });

  it("drops a late event for a run the post-reconnect snapshot says is no longer active", async () => {
    const { client, emit } = await setupClient();
    const events: LifecycleEvent[] = [];
    client.onLifecycle((e) => events.push(e));

    // A run is active, then the connection drops.
    emit("runtime:event", makeEvent("command_start", { command: "check" }, "run_old"));
    expect(events).toHaveLength(1);
    emit("disconnect", "transport close");

    // Reconnect — the server's snapshot says nothing is active anymore,
    // so run_old is now stale (its command_end was lost in the drop).
    emit("runtime:snapshot", makeState({ activeCommand: null }));

    // A late/buffered command_end for run_old still arrives afterward —
    // it must not resurrect a run the snapshot already closed out.
    emit("runtime:event", makeEvent("command_end", { success: true }, "run_old"));

    expect(events).toHaveLength(1); // only the original command_start
  });

  it("rejects buffered pre-reconnect events until a fresh snapshot lands, then accepts new ones", async () => {
    const { client, emit } = await setupClient();
    const events: LifecycleEvent[] = [];
    client.onLifecycle((e) => events.push(e));

    const beforeDisconnect = Date.now();
    emit("disconnect", "transport close");
    // Reconnect happens later — lastReconnectTs is stamped at that point.
    vi.setSystemTime(beforeDisconnect + 5000);
    emit("connect"); // stamps lastReconnectTs, does NOT clear awaitingSnapshot

    // A buffered event from BEFORE the disconnect finally arrives —
    // must be rejected: it predates the reconnect and no snapshot has
    // confirmed the post-reconnect world yet.
    emit("runtime:event", makeEvent("command_start", { command: "check" }, "run_buffered", undefined, beforeDisconnect - 1000));
    expect(events).toHaveLength(0);

    // The post-reconnect snapshot lands, clearing awaitingSnapshot.
    emit("runtime:snapshot", makeState({ activeCommand: null }));

    // A genuinely new event after reconnect is processed normally.
    emit("runtime:event", makeEvent("command_start", { command: "test" }, "run_fresh", undefined, Date.now()));
    expect(events).toHaveLength(1);
    expect(events[0].runId).toBe("run_fresh");
  });
});
