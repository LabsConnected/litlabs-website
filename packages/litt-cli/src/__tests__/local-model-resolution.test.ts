/**
 * LOCAL execution target — provider/model resolution.
 *
 * The regression these tests lock down:
 *
 *   Header said LOCAL / SIGNED OUT. Ollama was up with qwen3:4b-instruct
 *   installed. The footer still read "MiniMax M3 (Free)" — a persisted
 *   REMOTE selection — and a chat turn came back with the cloud-auth
 *   capability-gate message.
 *
 * Root cause: nothing in the routing path consulted executionTarget.
 * ModelRuntime.route() resolves (routingMode, selectedModel) against the
 * cloud catalog, so a persisted remote model stayed authoritative in
 * LOCAL mode and the request ended at a cloud/BYOK auth error for a lane
 * that needs no auth.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  localRoutePolicy,
  resolveLocalModel,
  localRoutedModel,
  isLocalModelId,
  ollamaTagOf,
  preferredFastLocalModel,
} from "../lib/local-model-resolution.js";
import { shouldBlockModelPath } from "../lib/capability-gate.js";
import { ModelRuntime } from "../lib/model-runtime.js";
import { resolveProviderAdapter } from "../lib/model-provider.js";
import type { LocalLaneStatus } from "../lib/local-lane.js";

const ENDPOINT = "http://127.0.0.1:11434";

/** The operator's real lane: Ollama up, qwen3:4b-instruct installed. */
const LANE_UP: LocalLaneStatus = {
  available: true,
  models: ["qwen3:4b-instruct", "qwen3:4b-instruct-16k"],
  endpoint: ENDPOINT,
  reason: null,
};

const LANE_DOWN: LocalLaneStatus = {
  available: false,
  models: [],
  endpoint: ENDPOINT,
  reason: `local model daemon not reachable at ${ENDPOINT} (fetch failed)`,
};

/** The persisted remote selection that was wrongly staying authoritative. */
const PERSISTED_REMOTE = "minimax-m3-free";

// ─── 1. Policy: which lane must serve? ──────────────────────────────

describe("localRoutePolicy — the LOCAL/signed-out matrix", () => {
  it("LOCAL + signed out + no cloud credential → the local daemon must serve", () => {
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: false,
      signedIn: false,
      requestedLocalModel: null,
      hasCloudCredential: false,
    })).toMatchObject({ kind: "local-required" });
  });

  it("local-only (LITT_LOCAL_MODE=1) → the local daemon must serve, cloud key or not", () => {
    // LOCAL_ONLY_GATE_MESSAGE promises the local server "remains
    // available" while cloud is blocked. Honouring a BYOK key here would
    // break that promise.
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: true,
      signedIn: false,
      requestedLocalModel: null,
      hasCloudCredential: true,
    })).toMatchObject({ kind: "local-required" });
  });

  it("an explicitly requested local model is never reinterpreted", () => {
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: false,
      signedIn: true,
      requestedLocalModel: "qwen3:4b-instruct",
      hasCloudCredential: true,
    })).toMatchObject({ kind: "local-required" });
  });

  it("LOCAL + signed in → local daemon is the only provider lane (no BYOK in LOCAL)", () => {
    // P0 fix: LOCAL mode must NEVER call OpenRouter or any other remote
    // provider, even when the user is signed in or has a BYOK key.
    // The local daemon (Ollama/LM Studio) is the only lane.
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: false,
      signedIn: true,
      requestedLocalModel: null,
      hasCloudCredential: true,
    })).toMatchObject({ kind: "local-required" });
  });

  it("LOCAL + signed out WITH a BYOK key → local daemon (no silent cloud fallback)", () => {
    // P0 fix: A BYOK key does NOT make cloud routing available in LOCAL
    // mode. The persisted remote preference stays in the store for /remote
    // use, but LOCAL always routes to the local daemon.
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: false,
      signedIn: false,
      requestedLocalModel: null,
      hasCloudCredential: true,
    })).toMatchObject({ kind: "local-required" });
  });

  it("REMOTE target is never forced local", () => {
    for (const localOnly of [false]) {
      expect(localRoutePolicy({
        executionTarget: "remote",
        localOnly,
        signedIn: false,
        requestedLocalModel: "qwen3:4b-instruct",
        hasCloudCredential: false,
      })).toEqual({ kind: "catalog" });
    }
  });

  it("unresolved auth (null) in LOCAL → local daemon (LOCAL is always local-required)", () => {
    // P0 fix: Regardless of auth state, LOCAL mode always requires the
    // local daemon. Auth resolution does not change the provider lane.
    expect(localRoutePolicy({
      executionTarget: "local",
      localOnly: false,
      signedIn: null,
      requestedLocalModel: null,
      hasCloudCredential: false,
    })).toMatchObject({ kind: "local-required" });
  });
});

// ─── 2. Which installed model serves? ───────────────────────────────

describe("resolveLocalModel", () => {
  it("honours an explicitly requested installed model exactly", () => {
    const out = resolveLocalModel(LANE_UP, "qwen3:4b-instruct");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.resolution.tag).toBe("qwen3:4b-instruct");
    expect(out.resolution.canonicalId).toBe("ollama:qwen3:4b-instruct");
    expect(out.resolution.provider).toBe("ollama");
  });

  it("accepts the canonical 'ollama:' form of the same request", () => {
    const out = resolveLocalModel(LANE_UP, "ollama:qwen3:4b-instruct");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.resolution.tag).toBe("qwen3:4b-instruct");
  });

  it("HARD-FAILS when the requested local model is not installed", () => {
    const out = resolveLocalModel(LANE_UP, "llama3:70b");
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toContain("llama3:70b");
    expect(out.error).toContain("not installed");
    // The message must be actionable: what IS installed, and how to fix.
    expect(out.error).toContain("qwen3:4b-instruct");
    expect(out.error).toContain("ollama pull llama3:70b");
  });

  it("never silently substitutes a different tag for an explicit request", () => {
    // "qwen3:4b" is a DIFFERENT model from "qwen3:4b-instruct".
    const out = resolveLocalModel(LANE_UP, "qwen3:4b");
    expect(out.ok).toBe(false);
  });

  it("resolves a bare family name to the installed tag", () => {
    const out = resolveLocalModel(LANE_UP, "qwen3");
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.resolution.tag).toBe("qwen3:4b-instruct");
  });

  it("with no explicit request, uses the lane preference order", () => {
    const out = resolveLocalModel(LANE_UP, null);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(LANE_UP.models).toContain(out.resolution.tag);
  });

  it("a persisted REMOTE selection never becomes the local model", () => {
    // The controller passes null here for a non-local selection — the
    // point of the fix. Prove the outcome is a real installed tag and
    // not the MiniMax id.
    const out = resolveLocalModel(LANE_UP, null);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.resolution.tag).not.toBe(PERSISTED_REMOTE);
    expect(out.resolution.canonicalId.startsWith("ollama:")).toBe(true);
  });

  it("fails clearly, with the probe's reason, when the daemon is down", () => {
    const out = resolveLocalModel(LANE_DOWN, "qwen3:4b-instruct");
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error).toContain("qwen3:4b-instruct");
    expect(out.error).toContain("not reachable");
  });

  it("fails when the daemon is up but has no models", () => {
    const out = resolveLocalModel(
      { available: false, models: [], endpoint: ENDPOINT, reason: "local model daemon is running but has no models installed" },
      null,
    );
    expect(out.ok).toBe(false);
  });
});

// ─── 3. The RoutedModel handed to the adapter layer ─────────────────

describe("localRoutedModel — cannot become a remote call", () => {
  const routed = (() => {
    const out = resolveLocalModel(LANE_UP, "qwen3:4b-instruct");
    if (!out.ok) throw new Error(out.error);
    return localRoutedModel(out.resolution);
  })();

  it("is servedBy ollama with the installed tag as the provider model id", () => {
    expect(routed.servedBy).toBe("ollama");
    expect(routed.provider).toBe("ollama");
    expect(routed.providerModelId).toBe("qwen3:4b-instruct");
    expect(routed.label).toBe("qwen3:4b-instruct");
  });

  it("carries NO OpenRouter id — the silent-reroute branch cannot fire", () => {
    // resolveProviderAdapter's OpenRouter fallback requires
    // routed.openRouterModelId. Withholding it makes a LOCAL route
    // structurally incapable of becoming a cloud call.
    expect(routed.openRouterModelId).toBeUndefined();
  });

  it("resolves to the credentialless local adapter with NO api key set", () => {
    const saved = { ...process.env };
    for (const k of ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY", "ANTHROPIC_API_KEY"]) {
      delete process.env[k];
    }
    try {
      const adapter = resolveProviderAdapter(routed, {});
      expect(adapter.providerId).toBe("ollama");
    } finally {
      Object.assign(process.env, saved);
    }
  });

  it("still resolves to Ollama even when a cloud key IS present", () => {
    const saved = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    try {
      const adapter = resolveProviderAdapter(routed, {});
      expect(adapter.providerId).toBe("ollama");
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  });
});

// ─── 4. ModelRuntime.routeLocal ─────────────────────────────────────

describe("ModelRuntime.routeLocal", () => {
  let saved: NodeJS.ProcessEnv;
  beforeEach(() => { saved = { ...process.env }; });
  afterEach(() => { process.env = saved; });

  it("REQUIREMENT E2: a persisted remote MiniMax selection yields Ollama in LOCAL mode", () => {
    const rt = new ModelRuntime(false);
    // Sanity: the catalog really does hold the MiniMax entry that was
    // showing in the footer, so this is the same id the cockpit had.
    expect(rt.registry.getById(PERSISTED_REMOTE)?.displayName).toContain("MiniMax");

    // The controller passes `null` for a non-local selection.
    const routed = rt.routeLocal(LANE_UP, null);

    expect(routed.servedBy).toBe("ollama");
    expect(routed.id.startsWith("ollama:")).toBe(true);
    expect(routed.id).not.toBe(PERSISTED_REMOTE);
    expect(routed.label).not.toContain("MiniMax");
  });

  it("REQUIREMENT E3: the resolved model is registered so the UI shows its real name", () => {
    const rt = new ModelRuntime(false);
    const routed = rt.routeLocal(LANE_UP, "qwen3:4b-instruct");
    // brainLabel is what the footer/header badge renders in FIXED mode.
    expect(rt.brainLabel("fixed", routed.id)).toBe("qwen3:4b-instruct");
    expect(rt.getModel(routed.id)?.provider).toBe("ollama");
  });

  it("throws — never falls back to the catalog — when the model is missing", () => {
    const rt = new ModelRuntime(false);
    expect(() => rt.routeLocal(LANE_UP, "llama3:70b")).toThrow(/not installed/);
  });

  it("throws when the daemon is unreachable", () => {
    const rt = new ModelRuntime(false);
    expect(() => rt.routeLocal(LANE_DOWN, null)).toThrow(/not reachable/);
  });

  it("registerLocalModel is idempotent", () => {
    const rt = new ModelRuntime(false);
    const a = rt.routeLocal(LANE_UP, "qwen3:4b-instruct");
    const b = rt.routeLocal(LANE_UP, "qwen3:4b-instruct");
    expect(a.id).toBe(b.id);
    expect(rt.getAllModels().filter((m) => m.canonicalId === a.id)).toHaveLength(1);
  });
});

// ─── 5. The capability gate matrix (requirement C) ──────────────────

describe("capability gate — signed-out LOCAL Ollama is valid", () => {
  it("REQUIREMENT E1: local + signed out + Ollama available → NOT blocked", () => {
    expect(shouldBlockModelPath(false, "local", false, true)).toBe(false);
  });

  it("local-only + signed out + Ollama available → NOT blocked", () => {
    expect(shouldBlockModelPath(false, "local", true, true)).toBe(false);
  });

  it("local + signed out + NO local model → blocked (nothing can serve)", () => {
    expect(shouldBlockModelPath(false, "local", false, false)).toBe(true);
  });

  it("local-only + NO local model → blocked", () => {
    expect(shouldBlockModelPath(true, "local", true, false)).toBe(true);
  });

  it("local-only + remote target → always blocked", () => {
    expect(shouldBlockModelPath(true, "remote", true, true)).toBe(true);
  });

  it("remote target, not local-only → gate does not block (auth is downstream)", () => {
    expect(shouldBlockModelPath(false, "remote", false, false)).toBe(false);
  });
});

// ─── 6. id helpers ──────────────────────────────────────────────────

describe("local model id helpers", () => {
  it("recognises canonical local ids and only those", () => {
    expect(isLocalModelId("ollama:qwen3:4b-instruct")).toBe(true);
    expect(isLocalModelId(PERSISTED_REMOTE)).toBe(false);
    expect(isLocalModelId(null)).toBe(false);
  });

  it("strips the canonical prefix without touching a bare tag", () => {
    expect(ollamaTagOf("ollama:qwen3:4b-instruct")).toBe("qwen3:4b-instruct");
    expect(ollamaTagOf("qwen3:4b-instruct")).toBe("qwen3:4b-instruct");
  });
});

// ─── 7. Context-aware routing (2026-11-29) ──────────────────────────
//
// The PC bridge pins per-lane models whose num_ctx differs wildly
// (litt-builder:8k = 8192, litt-hermes:16k = 16384). Routing must use
// the PROVEN effective window — never the trained maximum, never a
// guess — and reroute to a fitting model instead of hitting an
// HTTP 400 context-overflow mid-run.

import {
  estimateAskContextTokens,
  selectContextFitModel,
} from "../lib/local-model-resolution.js";
import { probeLocalModelInfo, resetLocalLaneCache } from "../lib/local-lane.js";
import type { OllamaModelInfo } from "../lib/local-lane.js";
import { ollamaShowContextWindow, ollamaShowCapabilities } from "@litt/models";

const INFO: ReadonlyMap<string, OllamaModelInfo> = new Map([
  ["litt-builder:8k", { contextWindow: 8192, capabilities: ["completion", "tools"] }],
  ["litt-hermes-fast:4k", { contextWindow: 4096, capabilities: ["completion"] }],
  ["litt-hermes:16k", { contextWindow: 16384, capabilities: ["completion", "tools"] }],
  ["mystery:latest", { contextWindow: null, capabilities: [] }],
]);

describe("ollamaShowContextWindow — effective num_ctx, not trained max", () => {
  it("reads num_ctx from parameters", () => {
    expect(ollamaShowContextWindow({
      parameters: "num_ctx 8192\ntemperature 0.2\n",
      model_info: { "qwen3.context_length": 262144 },
    })).toBe(8192);
  });

  it("reads PARAMETER num_ctx from the modelfile", () => {
    expect(ollamaShowContextWindow({
      modelfile: "FROM litt-hermes:16k\nPARAMETER num_ctx 16384\n",
    })).toBe(16384);
  });

  it("no num_ctx → Ollama's 4096 default bounds the trained maximum", () => {
    expect(ollamaShowContextWindow({
      model_info: { "qwen3.context_length": 262144 },
    })).toBe(4096);
  });

  it("returns null when the body carries no signal", () => {
    expect(ollamaShowContextWindow({})).toBeNull();
    expect(ollamaShowContextWindow(null)).toBeNull();
  });

  it("capabilities pass through as a string list", () => {
    expect(ollamaShowCapabilities({ capabilities: ["completion", "tools", 3] }))
      .toEqual(["completion", "tools"]);
    expect(ollamaShowCapabilities({})).toEqual([]);
  });
});

describe("estimateAskContextTokens", () => {
  it("adds question + history + tools chars/4 plus the lane reserve", () => {
    const chat = estimateAskContextTokens({
      question: "hi", priorMessages: [], toolsJson: "[]", execMode: "chat",
    });
    expect(chat).toBe(Math.ceil((2 + 2) / 4) + 1000);
    const agent = estimateAskContextTokens({
      question: "x".repeat(400),
      priorMessages: [{ content: "y".repeat(400) }],
      toolsJson: "z".repeat(400),
      execMode: "agent",
    });
    expect(agent).toBe(Math.ceil(1200 / 4) + 6000);
  });
});

describe("selectContextFitModel", () => {
  const MODELS = ["litt-builder:8k", "litt-hermes-fast:4k", "litt-hermes:16k", "mystery:latest"];

  it("picks the smallest PROVEN window that fits", () => {
    expect(selectContextFitModel(MODELS, INFO, 5000, false)).toBe("litt-builder:8k");
    expect(selectContextFitModel(MODELS, INFO, 9000, false)).toBe("litt-hermes:16k");
  });

  it("never treats an unknown window as a fit", () => {
    expect(selectContextFitModel(["mystery:latest"], INFO, 100, false)).toBeNull();
  });

  it("agent lane excludes models that provably lack tools", () => {
    const noTools: ReadonlyMap<string, OllamaModelInfo> = new Map([
      ["chat-only:4k", { contextWindow: 16384, capabilities: ["completion"] }],
      ["tool-user:16k", { contextWindow: 16384, capabilities: ["completion", "tools"] }],
    ]);
    expect(selectContextFitModel(
      ["chat-only:4k", "tool-user:16k"], noTools, 9000, true,
    )).toBe("tool-user:16k");
  });

  it("empty capability list stays eligible (older daemons)", () => {
    const noCaps: ReadonlyMap<string, OllamaModelInfo> = new Map([
      ["old:8k", { contextWindow: 8192, capabilities: [] }],
    ]);
    expect(selectContextFitModel(["old:8k"], noCaps, 5000, true)).toBe("old:8k");
  });
});

describe("resolveLocalModel — contextWindow propagation", () => {
  it("carries the probed effective window onto the resolution", () => {
    const lane: LocalLaneStatus = {
      available: true, models: ["litt-builder:8k"], endpoint: ENDPOINT, reason: null,
    };
    const out = resolveLocalModel(lane, "litt-builder:8k", INFO);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.resolution.contextWindow).toBe(8192);
  });

  it("leaves contextWindow undefined when no probe ran", () => {
    const out = resolveLocalModel(LANE_UP, "qwen3:4b-instruct");
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.resolution.contextWindow).toBeUndefined();
  });
});

describe("probeLocalModelInfo", () => {
  const lane: LocalLaneStatus = {
    available: true,
    models: ["a:1", "b:2"],
    endpoint: "http://127.0.0.1:11434",
    reason: null,
  };

  beforeEach(() => resetLocalLaneCache());

  it("fetches /api/show per model and parses num_ctx + capabilities", async () => {
    const fetchImpl = (async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (u.endsWith("/api/show")) {
        const model = JSON.parse(init?.body ?? "{}").model;
        return {
          ok: true,
          json: async () => ({
            parameters: model === "a:1" ? "num_ctx 8192" : "num_ctx 4096",
            capabilities: ["completion", "tools"],
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch;

    const info = await probeLocalModelInfo(lane, { fetchImpl, force: true });
    expect(info.get("a:1")?.contextWindow).toBe(8192);
    expect(info.get("b:2")?.contextWindow).toBe(4096);
    expect(info.get("a:1")?.capabilities).toContain("tools");
  });

  it("a failing show call drops only that model — never throws", async () => {
    const fetchImpl = (async (url: unknown, init?: { body?: string }) => {
      const model = JSON.parse(init?.body ?? "{}").model;
      if (model === "a:1") throw new Error("boom");
      return {
        ok: true,
        json: async () => ({ parameters: "num_ctx 2048", capabilities: ["completion"] }),
      } as Response;
    }) as typeof fetch;

    const info = await probeLocalModelInfo(lane, { fetchImpl, force: true });
    expect(info.has("a:1")).toBe(false);
    expect(info.get("b:2")?.contextWindow).toBe(2048);
  });

  /**
   * Latency regression (Task 5, P0 runtime repair, 2026-12-08): a live
   * `litt ask --json` bisection (LITT_PERF=1) measured ~48-52ms for the
   * per-model /api/show batch with 7 models installed — two sequential
   * waves at the old concurrency cap of 6 (6, then 1) instead of one. A
   * realistic install (7-16 models) should complete in a single wave.
   * The cap still exists to protect a daemon with genuinely "dozens" of
   * models (the original intent) — only the threshold moved.
   */
  it("batches realistic installs (up to 16 models) in a single wave, not several", async () => {
    const manyModels = Array.from({ length: 16 }, (_, i) => `model-${i}`);
    const manyLane: LocalLaneStatus = {
      available: true,
      models: manyModels,
      endpoint: "http://127.0.0.1:11434",
      reason: null,
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = (async (url: unknown, init?: { body?: string }) => {
      const u = String(url);
      if (!u.endsWith("/api/show")) throw new Error(`unexpected fetch ${u}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const model = JSON.parse(init?.body ?? "{}").model;
      return {
        ok: true,
        json: async () => ({ parameters: "num_ctx 8192", capabilities: ["tools"] }),
      } as Response;
    }) as typeof fetch;

    const info = await probeLocalModelInfo(manyLane, { fetchImpl, force: true });
    expect(info.size).toBe(16);
    // The regression: with the old cap of 6, maxInFlight would be 6 (two
    // waves of 6 + 4). All 16 running at once proves it's a single wave.
    expect(maxInFlight).toBe(16);
  });
});

describe("preferredFastLocalModel — casual-turn model preference", () => {
  const laneWith = (models: string[]): LocalLaneStatus => ({
    available: true, models, endpoint: ENDPOINT, reason: null,
  });

  it("prefers the fastest measured-accurate build for the tool-free casual lane", () => {
    // Benchmark 2026-12-11 (scripts/bench-models.mjs, bench-results.md):
    // coder:8k 43.3 tok/s and coder:16k 43.4 tok/s both scored 3/3 on the
    // accuracy probes, against opencode:8k's 9.7 tok/s (57% CPU) and
    // builder:8k's 12.4 tok/s. Casual turns never execute tools, so the
    // coder builds' lack of tool-calling is not a cost here — throughput
    // and accuracy are the only criteria. Tool-capable builds remain in
    // the list for machines without a coder build.
    const lane = laneWith(["litt-builder:8k", "litt-opencode:8k", "litt-coder:8k"]);
    expect(preferredFastLocalModel(lane)).toBe("litt-coder:8k");
  });

  it("falls back to a tool-capable build when no coder build is installed", () => {
    const lane = laneWith(["litt-builder:8k", "litt-opencode:8k"]);
    expect(preferredFastLocalModel(lane)).toBe("litt-opencode:8k");
  });

  it("does not choose a model measured to return empty content when a working one is installed", () => {
    // Regression: the preference list led with litt-hermes-fast:4k, which
    // returned empty content for every instruction/tool probe, so casual
    // turns were served by a model that answered nothing.
    const lane = laneWith(["litt-hermes-fast:4k", "litt-opencode:8k"]);
    expect(preferredFastLocalModel(lane)).toBe("litt-opencode:8k");
    // A builder-only machine has no fast-class model: null means "use the
    // normally resolved model", which is the builder anyway — the fast lane
    // must not claim it just to have an answer.
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k"]))).toBeNull();
  });

  it("falls through the preference order", () => {
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k", "litt-fast:2k"]))).toBe("litt-fast:2k");
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k", "litt-tools:4k"]))).toBe("litt-tools:4k");
  });

  it("bare preference names match tagged installs", () => {
    expect(preferredFastLocalModel(laneWith(["litt-fast:2k"]))).toBe("litt-fast:2k");
  });

  it("generic fallback catches unlisted fast builds", () => {
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k", "litt-hermes-fast:32k"]))).toBe("litt-hermes-fast:32k");
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k", "litt-opencode:32k"]))).toBe("litt-opencode:32k");
  });

  it("returns null when no fast build is installed or lane is down", () => {
    expect(preferredFastLocalModel(laneWith(["litt-builder:8k", "qwen3:4b"]))).toBeNull();
    expect(preferredFastLocalModel({ available: false, models: ["litt-fast:2k"], endpoint: ENDPOINT, reason: "down" })).toBeNull();
    expect(preferredFastLocalModel(laneWith([]))).toBeNull();
  });
});
