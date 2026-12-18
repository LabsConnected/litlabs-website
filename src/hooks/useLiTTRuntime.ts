"use client";

/**
 * useLiTTRuntime — the ONE Socket.IO consumer for canonical agent runtime state.
 *
 * Phase 2D: Both PowerShell and litbit-web must consume the same canonical
 * RuntimeStore from terminal-server. This hook is the web-side boundary.
 *
 * Flow:
 *   socket connect → runtime:snapshot → runtime:state updates → runtime:event activity
 *   disconnect → mark stale/offline
 *   reconnect → full snapshot resync
 *
 * Freshness is derived from heartbeat timestamps:
 *   fresh       — heartbeat within 2x interval
 *   stale       — heartbeat older than 2x interval, or failures >= maxFailures
 *   unreachable — socket disconnected
 *
 * Multiple components should use this hook; it manages a single shared
 * Socket.IO connection internally. Do NOT create independent socket
 * listeners in visual components.
 */

import { useEffect, useRef, useState, useCallback } from "react";
import { io, type Socket } from "socket.io-client";
import { useClerkAuth } from "@/hooks/useClerkAuth";
import {
  TERMINAL_SERVICE_SLEEPING_CODE,
  TERMINAL_SERVICE_SLEEPING_MESSAGE,
} from "@/lib/studio/slept-service-error";

// ─── Types (mirror @litt/agent-core RuntimeState) ──────────────────

export interface HeartbeatStatus {
  seq: number;
  lastHeartbeatAt: number;
  failures: number;
  maxFailures: number;
  intervalMs: number;
  latencyMs: number | null;
}

export interface ActiveCommand {
  command: string;
  args: string[];
  startedAt: number;
  cwd: string;
  runId: string;
}

export interface LastResult {
  command: string;
  success: boolean;
  exitCode: number | null;
  durationMs: number;
  finishedAt: number;
  message: string;
  runId: string;
}

export interface ProjectContext {
  root: string;
  name: string;
  branch: string | null;
  remote: string | null;
  isGitRepo: boolean;
}

export interface RuntimeState {
  phase: string;
  project: ProjectContext | null;
  branch: string | null;
  model: string | null;
  profile: string | null;
  gitChanges: number;
  online: boolean;
  pingMs: number;
  contextTokens: number;
  heartbeat: HeartbeatStatus;
  activeCommand: ActiveCommand | null;
  lastResult: LastResult | null;
  updatedAt: number;
}

export type RuntimeFreshness = "fresh" | "stale" | "unreachable";

export interface RuntimeEvent {
  type: string;
  ts: number;
  data: Record<string, unknown>;
}

export interface UseLiTTRuntimeResult {
  state: RuntimeState | null;
  freshness: RuntimeFreshness;
  connected: boolean;
  events: RuntimeEvent[];
  error: string | null;
  /** Manual re-check after a slept-service stop; no-op for socket transport. */
  retry: () => void;
}

// ─── Singleton socket management ───────────────────────────────────
// One socket shared across all hook instances.

let sharedSocket: Socket | null = null;
let refCount = 0;
let lastSnapshot: RuntimeState | null = null;
let lastEvent: RuntimeEvent[] = [];

function getSharedSocket(url: string, token?: string | null): Socket {
  if (sharedSocket) return sharedSocket;

  const auth = token ? { token } : {};
  sharedSocket = io(url, {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 1000,
    auth,
  });

  // Snapshot on connect/reconnect
  sharedSocket.on("runtime:snapshot", (snapshot: RuntimeState) => {
    lastSnapshot = snapshot;
  });

  // Incremental state updates
  sharedSocket.on("runtime:state", (state: RuntimeState) => {
    lastSnapshot = state;
  });

  // Event stream (keep last 50)
  sharedSocket.on("runtime:event", (event: RuntimeEvent) => {
    lastEvent = [...lastEvent, event].slice(-50);
  });

  return sharedSocket;
}

// ─── Shared relay poller ───────────────────────────────────────────
// Same-origin status feed: one poller shared across all hook instances.
// Polls GET /api/runtime-feed (the web server proxies the identical
// terminal-server snapshot over the internal service connection), so the
// browser never needs a direct WebSocket URL to the terminal server.

interface RelaySubscriber {
  onSnapshot: (snapshot: RuntimeState) => void;
  onStatus: (connected: boolean, error: string | null) => void;
  getToken?: () => Promise<string | null>;
}

const relaySubscribers = new Set<RelaySubscriber>();
let relayTimer: ReturnType<typeof setTimeout> | null = null;
let relayRefCount = 0;
let relayStarted = false;
let relayPollMs = 5000;
let relayConsecutiveFailures = 0;
let relaySleeping = false;

/** Consecutive failures required before the relay poll starts backing off. */
export const RELAY_BACKOFF_THRESHOLD = 3;
/** Absolute cap for a backed-off relay poll delay, in milliseconds. */
export const RELAY_BACKOFF_MAX_MS = 60_000;

/**
 * Delay before the next relay poll, given the base interval and how many
 * polls in a row have failed. Below the threshold the base interval is
 * used unchanged. At the threshold the interval stretches 6x, and beyond
 * it 12x, never exceeding RELAY_BACKOFF_MAX_MS (and never dropping below
 * the base interval). With the default 5s base that is exactly:
 * 5s -> 30s -> 60s cap. The first success resets the failure count to 0,
 * so polling returns to the base interval (see pollRelayOnce).
 */
export function computeRelayBackoffDelayMs(
  baseMs: number,
  consecutiveFailures: number,
): number {
  if (consecutiveFailures < RELAY_BACKOFF_THRESHOLD) return baseMs;
  const multiplier = consecutiveFailures === RELAY_BACKOFF_THRESHOLD ? 6 : 12;
  return Math.max(baseMs, Math.min(baseMs * multiplier, RELAY_BACKOFF_MAX_MS));
}

async function pollRelayOnce(): Promise<void> {
  try {
    const token = await [...relaySubscribers][0]?.getToken?.();
    const resp = await fetch("/api/runtime-feed", {
      credentials: "same-origin",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!resp.ok) {
      // Read the honest machine-readable code when available, but never
      // surface raw bodies — they may contain infra details.
      let code = `relay HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as { code?: string };
        if (body && typeof body.code === "string") code = body.code;
      } catch {
        /* ignore body parse failures */
      }
      const error = new Error(
        code === TERMINAL_SERVICE_SLEEPING_CODE
          ? TERMINAL_SERVICE_SLEEPING_MESSAGE
          : code,
      );
      (error as { code?: string }).code = code;
      throw error;
    }
    const body = (await resp.json()) as { snapshot?: RuntimeState | null };
    const snapshot = body?.snapshot ?? null;
    if (snapshot) {
      // First success resets the backoff to the base interval.
      relayConsecutiveFailures = 0;
      relaySleeping = false;
      lastSnapshot = snapshot;
      for (const sub of relaySubscribers) {
        sub.onSnapshot(snapshot);
        sub.onStatus(true, null);
      }
    } else {
      throw new Error("relay returned no snapshot");
    }
  } catch (err) {
    if ((err as { code?: unknown }).code === TERMINAL_SERVICE_SLEEPING_CODE) {
      // Intentionally slept service: report once and stop. Polling a
      // service Larry put to sleep only floods the console with 503s;
      // the manual retry() re-check is the only way back in.
      relaySleeping = true;
    }
    relayConsecutiveFailures++;
    const message = err instanceof Error ? err.message : "relay failed";
    for (const sub of relaySubscribers) {
      sub.onStatus(false, message);
    }
  }
}

function scheduleNextRelayPoll(): void {
  if (!relayStarted || relaySleeping) return;
  if (relayTimer) clearTimeout(relayTimer);
  relayTimer = setTimeout(() => {
    relayTimer = null;
    void runRelayPoll();
  }, computeRelayBackoffDelayMs(relayPollMs, relayConsecutiveFailures));
}

async function runRelayPoll(): Promise<void> {
  if (!relayStarted) return;
  // Skip poll ticks while the tab is hidden — the feed-down state is
  // already reported truthfully, and a hidden tab must not keep firing
  // failing requests. Mirrors the pattern in useProjectRuntime.
  if (typeof document !== "undefined" && document.hidden) {
    scheduleNextRelayPoll();
    return;
  }
  await pollRelayOnce();
  scheduleNextRelayPoll();
}

function subscribeRelay(subscriber: RelaySubscriber, pollMs: number): void {
  relaySubscribers.add(subscriber);
  relayRefCount++;
  if (relayStarted && relaySleeping) {
    // A later panel mounting in the same session inherits the plain
    // asleep state without firing another doomed request.
    subscriber.onStatus(false, TERMINAL_SERVICE_SLEEPING_MESSAGE);
    return;
  }
  if (!relayStarted) {
    relayStarted = true;
    relayPollMs = pollMs;
    relayConsecutiveFailures = 0;
    relaySleeping = false;
    // Poll immediately so the feed resolves on mount, then on interval.
    void runRelayPoll();
  }
}

function unsubscribeRelay(subscriber: RelaySubscriber): void {
  relaySubscribers.delete(subscriber);
  relayRefCount--;
  if (relayRefCount <= 0) {
    relayStarted = false;
    relayConsecutiveFailures = 0;
    relaySleeping = false;
    if (relayTimer) {
      clearTimeout(relayTimer);
      relayTimer = null;
    }
    relayRefCount = 0;
  }
}

/** Manual re-check: clears the slept stop and polls exactly once. */
function retryRelay(): void {
  if (!relayStarted) return;
  relaySleeping = false;
  relayConsecutiveFailures = 0;
  if (relayTimer) {
    clearTimeout(relayTimer);
    relayTimer = null;
  }
  void runRelayPoll();
}

// ─── Freshness computation ─────────────────────────────────────────

function computeFreshness(
  state: RuntimeState | null,
  connected: boolean,
  now: number,
): RuntimeFreshness {
  if (!connected) return "unreachable";
  if (!state) return "unreachable";

  const hb = state.heartbeat;
  if (!hb) return "stale";

  const elapsed = now - (hb.lastHeartbeatAt || 0);
  const staleThreshold = (hb.intervalMs || 15000) * 2;

  if (hb.lastHeartbeatAt === 0) return "stale";
  if (elapsed > staleThreshold) return "stale";
  if ((hb.failures ?? 0) >= (hb.maxFailures ?? 3)) return "stale";

  return "fresh";
}

// ─── Hook ──────────────────────────────────────────────────────────

export function useLiTTRuntime(options?: {
  /** Explicit Socket.IO URL (dev harness override). Implies socket transport. */
  url?: string;
  /**
   * Transport for the status feed.
   * - "relay" (default): same-origin GET /api/runtime-feed polling. Works
   *   everywhere the web app works — no NEXT_PUBLIC build-time URL, no
   *   public wss domain, no CORS knobs. The server proxies the identical
   *   terminal-server snapshot over the internal service connection.
   * - "socket": direct Socket.IO to the terminal server (dev harness /
   *   explicit override). Needs a reachable WS URL.
   */
  transport?: "relay" | "socket";
  /** Auth token for terminal server (socket transport only). undefined = not yet loaded (wait). null = no auth. string = auth. */
  token?: string | null | undefined;
  pollIntervalMs?: number;
}): UseLiTTRuntimeResult {
  const { getToken } = useClerkAuth();
  const transport = options?.transport ?? (options?.url ? "socket" : "relay");

  const wsUrl =
    options?.url ??
    process.env.NEXT_PUBLIC_TERMINAL_WS_URL ??
    "http://127.0.0.1:4001";

  const token = options?.token ?? null;
  const pollMs = options?.pollIntervalMs ?? 5000;

  const [state, setState] = useState<RuntimeState | null>(lastSnapshot);
  const [connected, setConnected] = useState(false);
  const [events, setEvents] = useState<RuntimeEvent[]>(lastEvent);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // forces freshness recompute

  const socketRef = useRef<Socket | null>(null);

  // ── Relay transport: shared same-origin poller ────────────────────
  useEffect(() => {
    if (transport !== "relay") return;

    const subscriber = {
      getToken,
      onSnapshot: (snapshot: RuntimeState) => {
        lastSnapshot = snapshot;
        setState(snapshot);
      },
      onStatus: (ok: boolean, err: string | null) => {
        setConnected(ok);
        setError(err);
      },
    };
    subscribeRelay(subscriber, pollMs);
    // Sync immediately if a snapshot is already known
    if (lastSnapshot) setState(lastSnapshot);

    return () => {
      unsubscribeRelay(subscriber);
    };
  }, [getToken, transport, pollMs]);

  // ── Socket transport: direct Socket.IO (unchanged legacy path) ────
  // Connect / disconnect
  // Wait for token before connecting — connecting without auth causes 401s.
  // If no token is provided (null), we still connect (for test/dev without auth).
  // If a token is explicitly undefined, we skip connection.
  useEffect(() => {
    if (transport !== "socket") return;

    // If token was explicitly set to undefined (vs null), don't connect yet
    // null = "no token provided, connect anyway" (for dev without auth)
    // undefined = "token not yet loaded, wait"
    // string = "token loaded, connect with auth"
    const shouldConnect = token !== undefined;
    if (!shouldConnect) return;

    refCount++;
    const socket = getSharedSocket(wsUrl, token ?? undefined);
    socketRef.current = socket;

    const onConnect = () => {
      setConnected(true);
      setError(null);
      // Snapshot is received via runtime:snapshot listener
      if (lastSnapshot) setState(lastSnapshot);
    };

    const onDisconnect = (reason: string) => {
      setConnected(false);
      setError(reason);
      // Retain last known snapshot — do NOT clear it
      // Freshness will show stale/unreachable
    };

    const onConnectError = (err: Error) => {
      setConnected(false);
      setError(err.message);
    };

    const onSnapshot = (snapshot: RuntimeState) => {
      lastSnapshot = snapshot;
      setState(snapshot);
    };

    const onState = (s: RuntimeState) => {
      lastSnapshot = s;
      setState(s);
    };

    const onEvent = (event: RuntimeEvent) => {
      lastEvent = [...lastEvent, event].slice(-50);
      setEvents([...lastEvent]);
    };

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on("runtime:snapshot", onSnapshot);
    socket.on("runtime:state", onState);
    socket.on("runtime:event", onEvent);

    // If already connected, sync immediately
    if (socket.connected) {
      setConnected(true);
      if (lastSnapshot) setState(lastSnapshot);
    }

    return () => {
      // If we returned early (no token), there's nothing to clean up
      if (!shouldConnect || !socketRef.current) return;

      const socket = socketRef.current;
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off("runtime:snapshot", onSnapshot);
      socket.off("runtime:state", onState);
      socket.off("runtime:event", onEvent);

      refCount--;
      if (refCount <= 0 && sharedSocket) {
        sharedSocket.disconnect();
        sharedSocket = null;
        lastSnapshot = null;
        lastEvent = [];
        refCount = 0;
      }
      socketRef.current = null;
    };
  }, [wsUrl, token, transport]);

  // Freshness tick — recompute periodically based on wall clock
  useEffect(() => {
    const timer = setInterval(() => {
      setTick((t) => t + 1);
    }, pollMs);
    return () => clearInterval(timer);
  }, [pollMs]);

  const freshness = computeFreshness(state, connected, Date.now());

  const retry = useCallback(() => {
    if (transport === "relay") retryRelay();
  }, [transport]);

  return { state, freshness, connected, events, error, retry };
}

// ─── Pure helpers (exported for testing) ───────────────────────────

export { computeFreshness };
