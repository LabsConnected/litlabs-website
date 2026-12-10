/**
 * Probe budget — regression tests for the sequential-vs-parallel probe cost.
 *
 * The defect these lock down: probeOllamaRoute() used to walk candidates in
 * priority order, paying `timeoutMs` for EACH hung route before trying the
 * next. A phone whose PC was asleep (LAN + Tailscale both hung) therefore
 * spent ~2× the timeout — measured live at 16.2s — before the agent loop even
 * started, which `durationMs` never reported. Racing the candidates bounds the
 * whole probe to a single budget.
 *
 * Priority must NOT change: when several routes answer, the highest-priority
 * one still wins, no matter who answered first.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  probeOllamaRoute,
  type OllamaRouteCandidate,
} from "../ollama-route.js";

const LOCAL: OllamaRouteCandidate = {
  tier: "local",
  label: "LOCAL OLLAMA",
  endpoint: "http://localhost:11434",
};
const LAN: OllamaRouteCandidate = {
  tier: "lan",
  label: "LAN OLLAMA",
  endpoint: "http://192.168.0.77:11434",
};
const TAILSCALE: OllamaRouteCandidate = {
  tier: "tailscale",
  label: "TAILSCALE OLLAMA",
  endpoint: "http://100.107.123.73:11434",
};

function fakeTagsResponse(models: string[]) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ models: models.map((name) => ({ name, model: name })) }),
  } as Response;
}

/** A candidate that never answers on its own — only the abort signal ends it. */
function hangsUntilAbort(): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    // Keep the event loop alive until the abort fires: the probe's timer is
    // ref'd, but a live handle keeps the pending promise deterministic under
    // the test runner.
    const keepAlive = setInterval(() => {}, 5);
    const signal = (globalThis as { __signal?: AbortSignal }).__signal;
    signal?.addEventListener("abort", () => {
      clearInterval(keepAlive);
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      reject(err);
    });
  });
}

/**
 * Build a fetch where each endpoint behaves as scripted. The abort signal is
 * stashed on globalThis because the probe creates its own controller per
 * candidate and we cannot reach it otherwise.
 */
function fetchWhere(
  behaviour: Record<string, "ok" | "refuse" | "hang">,
): typeof fetch {
  return (async (input: string | URL, init?: { signal?: AbortSignal }) => {
    const endpoint = String(input).replace(/\/api\/tags$/, "");
    const mode = behaviour[endpoint];
    if (mode === "ok") return fakeTagsResponse(["litt-coder:8k"]);
    if (mode === "refuse") throw new Error("ECONNREFUSED");
    if (mode === "hang") {
      (globalThis as { __signal?: AbortSignal }).__signal = init?.signal;
      return hangsUntilAbort();
    }
    throw new Error(`unscripted fetch: ${endpoint}`);
  }) as typeof fetch;
}

describe("probeOllamaRoute — parallel probe budget", () => {
  it("costs ONE budget when several routes hang, where sequential costs one per route", async () => {
    const candidates = [LOCAL, LAN, TAILSCALE];
    // Local refuses instantly (as on the phone with no local daemon); both
    // remote routes hang (PC asleep / Tailscale down).
    const behaviour = {
      [LOCAL.endpoint]: "refuse",
      [LAN.endpoint]: "hang",
      [TAILSCALE.endpoint]: "hang",
    } as const;
    const timeoutMs = 400;

    const seqStart = Date.now();
    const sequential = await probeOllamaRoute({
      candidates,
      fetchImpl: fetchWhere({ ...behaviour }),
      timeoutMs,
    });
    const seqElapsed = Date.now() - seqStart;

    const parStart = Date.now();
    const parallel = await probeOllamaRoute({
      candidates,
      fetchImpl: fetchWhere({ ...behaviour }),
      timeoutMs,
      parallel: true,
    });
    const parElapsed = Date.now() - parStart;

    assert.equal(sequential.ok, false);
    assert.equal(parallel.ok, false);
    // Every route is still reported in both modes.
    assert.deepEqual(
      parallel.attempts.map((a) => a.tier),
      ["local", "lan", "tailscale"],
    );

    assert.ok(
      parElapsed < timeoutMs * 1.6,
      `parallel probe should cost ~one ${timeoutMs}ms budget, took ${parElapsed}ms`,
    );
    assert.ok(
      seqElapsed > parElapsed * 1.5,
      `sequential should still pay per-hung-route (seq ${seqElapsed}ms vs par ${parElapsed}ms)`,
    );
  });

  it("keeps priority: the highest-priority healthy route wins, not the fastest to answer", async () => {
    const result = await probeOllamaRoute({
      candidates: [LOCAL, LAN, TAILSCALE],
      fetchImpl: (async (input: string | URL) => {
        const endpoint = String(input).replace(/\/api\/tags$/, "");
        // Tailscale answers instantly; local answers a moment later. Priority
        // must still hand the win to local.
        if (endpoint === TAILSCALE.endpoint) return fakeTagsResponse(["t"]);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return fakeTagsResponse(["l"]);
      }) as typeof fetch,
      timeoutMs: 2_000,
      parallel: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.tier, "local");
    assert.equal(result.label, "LOCAL OLLAMA");
    assert.equal(result.endpoint, LOCAL.endpoint);
    assert.deepEqual(result.models, ["l"]);
    // All three were probed, and all three succeeded.
    assert.equal(result.attempts.length, 3);
    assert.equal(result.attempts.filter((a) => a.ok).length, 3);
    assert.equal(result.reason, null);
  });

  it("stays fast when every route is healthy", async () => {
    const start = Date.now();
    const result = await probeOllamaRoute({
      candidates: [LOCAL, LAN, TAILSCALE],
      fetchImpl: fetchWhere({
        [LOCAL.endpoint]: "ok",
        [LAN.endpoint]: "ok",
        [TAILSCALE.endpoint]: "ok",
      }),
      timeoutMs: 2_000,
      parallel: true,
    });
    const elapsed = Date.now() - start;

    assert.equal(result.ok, true);
    assert.equal(result.tier, "local");
    assert.ok(elapsed < 500, `healthy parallel probe should be immediate, took ${elapsed}ms`);
  });

  it("reports an actionable reason when every route fails in parallel mode", async () => {
    const result = await probeOllamaRoute({
      candidates: [LOCAL, LAN, TAILSCALE],
      fetchImpl: fetchWhere({
        [LOCAL.endpoint]: "refuse",
        [LAN.endpoint]: "refuse",
        [TAILSCALE.endpoint]: "refuse",
      }),
      timeoutMs: 200,
      parallel: true,
    });

    assert.equal(result.ok, false);
    assert.equal(result.tier, null);
    assert.equal(result.attempts.length, 3);
    assert.match(result.reason ?? "", /Ollama unreachable on every configured route/);
    assert.match(result.reason ?? "", /Tailscale/);
  });

  it("is opt-in: the default path still stops at the first success", async () => {
    const result = await probeOllamaRoute({
      candidates: [LOCAL, LAN, TAILSCALE],
      fetchImpl: fetchWhere({
        [LOCAL.endpoint]: "ok",
        [LAN.endpoint]: "ok",
        [TAILSCALE.endpoint]: "ok",
      }),
      timeoutMs: 500,
    });

    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 1, "sequential mode must not probe lower tiers");
  });
});
