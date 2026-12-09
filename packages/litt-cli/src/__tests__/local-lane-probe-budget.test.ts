/**
 * LiTT CLI probe budget — the CLI must opt into the parallel route probe.
 *
 * Regression guarded here: `probeLocalLane()` walks up to three Ollama routes
 * (local → LAN → Tailscale). Before this change it probed them sequentially,
 * so a phone whose PC was asleep paid the timeout once per hung route (16.2s
 * measured live, all of it before the agent loop and therefore missing from
 * `durationMs`). It now races them, bounding the whole probe to a single
 * budget while keeping the local > LAN > Tailscale preference.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { probeLocalLane, resetLocalLaneCache } from "../lib/local-lane.js";

const ENV_KEYS = [
  "LITT_OLLAMA_URL",
  "OLLAMA_LOCAL_URL",
  "OLLAMA_LAN_URL",
  "OLLAMA_TAILSCALE_URL",
  "OLLAMA_ROUTE_ORDER",
  "OLLAMA_ROUTE_STRICT",
  "OLLAMA_HOST_PC",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
  "LITT_LOCAL_ONLY",
  "LITT_LOCAL_MODE",
] as const;

let originals: Record<string, string | undefined>;

beforeEach(() => {
  originals = {};
  for (const key of ENV_KEYS) {
    originals[key] = process.env[key];
    delete process.env[key];
  }
  resetLocalLaneCache();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originals[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetLocalLaneCache();
});

function tagsOk(models: string[]) {
  return {
    ok: true,
    json: async () => ({ models: models.map((name) => ({ name, model: name })) }),
  } as Response;
}

/** Never answers on its own — only the probe's abort signal ends it. */
function hangUntilAbort(init?: { signal?: AbortSignal }): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const keepAlive = setInterval(() => {}, 5);
    init?.signal?.addEventListener("abort", () => {
      clearInterval(keepAlive);
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    });
  });
}

function scriptedFetch(
  script: Record<string, (init?: { signal?: AbortSignal }) => Promise<Response>>,
): typeof fetch {
  return (async (input: string | URL, init?: { signal?: AbortSignal }) => {
    const endpoint = String(input).replace(/\/api\/tags$/, "");
    const handler = script[endpoint];
    if (!handler) throw new Error(`unscripted fetch: ${endpoint}`);
    return handler(init);
  }) as typeof fetch;
}

describe("probeLocalLane — probe budget", () => {
  it("bounds the probe to one budget when two remote routes hang", async () => {
    process.env.OLLAMA_LAN_URL = "192.168.0.77:11434";
    process.env.OLLAMA_TAILSCALE_URL = "100.107.123.73:11434";

    const fetchImpl = scriptedFetch({
      // Phone with no local daemon: instant refusal.
      "http://localhost:11434": async () => {
        throw new Error("ECONNREFUSED");
      },
      // PC asleep: both remote routes hang.
      "http://192.168.0.77:11434": (init) => hangUntilAbort(init),
      "http://100.107.123.73:11434": (init) => hangUntilAbort(init),
    });

    const timeoutMs = 400;
    const start = Date.now();
    const status = await probeLocalLane({ fetchImpl, force: true, timeoutMs });
    const elapsed = Date.now() - start;

    expect(status.available).toBe(false);
    // One budget, not two: sequential probing cost 2 × timeoutMs here.
    expect(elapsed).toBeLessThan(timeoutMs * 1.6);
  });

  it("makes exactly ONE attempt when the daemon times out — no timeout retry", async () => {
    // Regression: the probe used to re-run the whole route walk when every
    // failure looked like a timeout, so an unavailable daemon cost 2 × budget
    // (2 × 8s in production). One attempt, one budget.
    let localCalls = 0;
    const fetchImpl = scriptedFetch({
      "http://localhost:11434": (init) => {
        localCalls += 1;
        return hangUntilAbort(init);
      },
    });

    const timeoutMs = 250;
    const start = Date.now();
    const status = await probeLocalLane({ fetchImpl, force: true, timeoutMs });
    const elapsed = Date.now() - start;

    expect(status.available).toBe(false);
    expect(localCalls).toBe(1);
    expect(elapsed).toBeLessThan(timeoutMs * 1.6);
  });

  it("does not retry a deterministic HTTP failure", async () => {
    let calls = 0;
    const fetchImpl = scriptedFetch({
      "http://localhost:11434": async () => {
        calls += 1;
        return new Response("Unavailable", { status: 503 });
      },
    });

    const status = await probeLocalLane({ fetchImpl, force: true, timeoutMs: 250 });
    expect(status.available).toBe(false);
    expect(calls).toBe(1);
  });

  it("still prefers local over Tailscale when both answer", async () => {
    process.env.OLLAMA_TAILSCALE_URL = "100.107.123.73:11434";

    const fetchImpl = scriptedFetch({
      "http://localhost:11434": async () => tagsOk(["litt-coder:8k"]),
      "http://100.107.123.73:11434": async () => tagsOk(["litt-coder:16k"]),
    });

    const status = await probeLocalLane({ fetchImpl, force: true });

    expect(status.available).toBe(true);
    expect(status.route).toBe("local");
    expect(status.endpoint).toBe("http://localhost:11434");
    expect(status.models).toEqual(["litt-coder:8k"]);
  });

  it("still falls back to Tailscale when local refuses", async () => {
    process.env.OLLAMA_TAILSCALE_URL = "100.107.123.73:11434";

    const fetchImpl = scriptedFetch({
      "http://localhost:11434": async () => {
        throw new Error("ECONNREFUSED");
      },
      "http://100.107.123.73:11434": async () => tagsOk(["litt-coder:8k"]),
    });

    const status = await probeLocalLane({ fetchImpl, force: true });

    expect(status.available).toBe(true);
    expect(status.route).toBe("tailscale");
    expect(status.routeLabel).toBe("TAILSCALE OLLAMA");
  });
});
