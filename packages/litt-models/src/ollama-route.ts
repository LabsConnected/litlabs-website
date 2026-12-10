/**
 * Multi-endpoint Ollama route resolution — "reach my PC from anywhere."
 *
 * ollama-endpoint.ts resolves to exactly ONE endpoint from env-var
 * precedence and never probes it — every existing call site relies on
 * that single-shot contract, so it is untouched.
 *
 * This module is a layer on top: it builds an ORDERED list of candidate
 * endpoints (local machine, home LAN, Tailscale) and probes them in
 * priority order with GET /api/tags, selecting the first one that
 * actually answers. This is what lets a phone on cellular data — off the
 * home Wi-Fi entirely — still reach the same Windows PC over Tailscale,
 * without the caller having to know which network it's on.
 *
 * Priority (highest → lowest):
 *   1. LITT_OLLAMA_URL       — explicit override, matches ollama-endpoint.ts.
 *      When set, it is the ONLY candidate: an explicit override must not
 *      be silently skipped in favour of a "healthier" endpoint.
 *   2. OLLAMA_LOCAL_URL      — this machine's own Ollama (default
 *      http://localhost:11434 when unset — always a candidate).
 *   3. OLLAMA_LAN_URL        — the PC's home-network address (falls back
 *      to the legacy OLLAMA_HOST_PC / OLLAMA_HOST / OLLAMA_BASE_URL
 *      names so existing configuration keeps working unchanged).
 *   4. OLLAMA_TAILSCALE_URL  — the PC's stable Tailscale hostname/IP,
 *      reachable from anywhere (cellular, another Wi-Fi, away from home).
 *
 * A tier is only a candidate when it resolves to a valid, non-duplicate
 * endpoint — an unset LAN or Tailscale var is skipped, not probed as
 * "undefined". Malformed values (via normalizeOllamaEndpoint) are
 * treated as unset, the same rule ollama-endpoint.ts already uses.
 *
 * Never reads process.env directly — the caller passes an env getter.
 */

import {
  resolveOllamaRouteCandidates,
  type EnvGetter,
  type OllamaRouteTier,
  type OllamaRouteCandidate,
} from "./ollama-endpoint.js";

export {
  OLLAMA_ROUTE_LABELS,
  REMOTE_LITT_LABEL,
  OLLAMA_ROUTE_ENV_VARS,
  resolveOllamaRouteCandidates,
} from "./ollama-endpoint.js";

export type {
  OllamaRouteTier,
  OllamaRouteCandidate,
} from "./ollama-endpoint.js";

/** One candidate's probe outcome — kept even on failure, for diagnostics. */
export interface OllamaRouteAttempt {
  tier: OllamaRouteTier;
  label: string;
  endpoint: string;
  ok: boolean;
  error: string | null;
}

export interface OllamaRouteResult {
  ok: boolean;
  tier: OllamaRouteTier | null;
  /** "LOCAL OLLAMA" / "LAN OLLAMA" / "TAILSCALE OLLAMA", or "" when ok=false. */
  label: string;
  endpoint: string | null;
  /** Model tags reported by the winning endpoint's /api/tags. */
  models: string[];
  /** Every candidate tried, in priority order, with its outcome. */
  attempts: OllamaRouteAttempt[];
  /**
   * Actionable failure text when ok=false — never set when ok=true.
   * Names what was tried and points at the likely fix (Tailscale not
   * running, PC offline, nothing configured).
   */
  reason: string | null;
}

export interface ProbeOllamaRouteOptions {
  getEnv?: EnvGetter;
  /** Injected fetch, for tests. */
  fetchImpl?: typeof fetch;
  /**
   * Timeout in ms. Per candidate when probing sequentially (the default);
   * the whole-probe budget when `parallel` is set.
   */
  timeoutMs?: number;
  /** Pre-built candidate list — skips resolveOllamaRouteCandidates. For tests. */
  candidates?: OllamaRouteCandidate[];
  /**
   * Probe every candidate concurrently instead of one after another.
   *
   * Priority still decides the winner — when several tiers answer, the
   * highest-priority one wins (local > LAN > Tailscale), exactly as the
   * sequential path does. Parallelism only changes the *cost* of failure:
   * one hung endpoint no longer consumes its timeout before a healthy
   * lower-priority tier is even tried, so the whole probe is bounded by
   * `timeoutMs` rather than `candidates.length * timeoutMs`.
   *
   * Default is off, so existing callers keep the sequential contract (and
   * its "stops at the first success" attempt list).
   */
  parallel?: boolean;
}

const DEFAULT_ROUTE_TIMEOUT_MS = 3_000;

/** Extract model tags from an Ollama /api/tags body. */
function parseTagNames(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const models = (body as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  const tags: string[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const tag = record.model ?? record.name;
    if (typeof tag === "string" && tag) tags.push(tag);
  }
  return tags;
}

/** One candidate's probe, including the model tags it reported (if any). */
interface CandidateProbeOutcome extends OllamaRouteAttempt {
  models: string[];
}

/**
 * Probe a single candidate's GET /api/tags once, never throwing.
 *
 * Uses an explicit controller plus a ref'd timer, NOT AbortSignal.timeout():
 * that helper's timer is unref'd, so when a probe is the only work left the
 * event loop drains before the abort ever fires and this promise never
 * settles. Real fetch hides it (an open socket refs the loop); an injected
 * fetch does not, which is why it surfaces under the test runner.
 */
async function probeCandidate(
  candidate: OllamaRouteCandidate,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<CandidateProbeOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(`The operation was aborted after ${timeoutMs}ms`, "TimeoutError"),
    );
  }, timeoutMs);
  try {
    const response = await doFetch(`${candidate.endpoint}/api/tags`, {
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ...candidate, ok: false, error: `HTTP ${response.status}`, models: [] };
    }
    const body = (await response.json()) as unknown;
    const models = parseTagNames(body);
    if (models.length === 0) {
      return { ...candidate, ok: false, error: "reachable but no models installed", models: [] };
    }
    return { ...candidate, ok: true, error: null, models };
  } catch (error) {
    return {
      ...candidate,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      models: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Strip the internal model list back down to the public attempt shape. */
function toAttempt(outcome: CandidateProbeOutcome): OllamaRouteAttempt {
  const { models: _models, ...attempt } = outcome;
  return attempt;
}

/**
 * Probe candidate Ollama endpoints in priority order and return the
 * first (highest-priority) one that answers GET /api/tags with at least
 * one model installed.
 *
 * Sequential by default: the whole point of the priority order is
 * "prefer local over LAN over Tailscale", and stopping at the first
 * success keeps the attempt list honest about what was actually tried.
 *
 * With `parallel: true` every candidate is probed at once and the winner
 * is still chosen by priority, not by who answered first — that keeps the
 * preference intact while bounding the probe to a single `timeoutMs`
 * instead of one timeout per hung candidate.
 *
 * Never throws — an unreachable network is an expected outcome here,
 * not an error condition.
 */
export async function probeOllamaRoute(
  options: ProbeOllamaRouteOptions = {},
): Promise<OllamaRouteResult> {
  const getEnv = options.getEnv ?? ((key: string) => process.env[key]);
  const configuredCandidates = resolveOllamaRouteCandidates(getEnv);
  const strict = getEnv("OLLAMA_ROUTE_STRICT") === "1";
  const candidates = strict
    ? configuredCandidates
    : options.candidates ?? configuredCandidates;
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ROUTE_TIMEOUT_MS;

  if (options.parallel && candidates.length > 1) {
    // Bounded by ONE timeoutMs for the whole probe, not one per candidate.
    // Array order is priority order, so .find() picks the highest-priority
    // success rather than whichever endpoint happened to answer first.
    const outcomes = await Promise.all(
      candidates.map((candidate) => probeCandidate(candidate, doFetch, timeoutMs)),
    );
    const attempts = outcomes.map(toAttempt);
    const winner = outcomes.find((outcome) => outcome.ok);
    if (!winner) {
      return {
        ok: false,
        tier: null,
        label: "",
        endpoint: null,
        models: [],
        attempts,
        reason: buildFailureReason(attempts),
      };
    }
    return {
      ok: true,
      tier: winner.tier,
      label: winner.label,
      endpoint: winner.endpoint,
      models: winner.models,
      attempts,
      reason: null,
    };
  }

  const attempts: OllamaRouteAttempt[] = [];

  for (const candidate of candidates) {
    const outcome = await probeCandidate(candidate, doFetch, timeoutMs);
    attempts.push(toAttempt(outcome));
    if (!outcome.ok) continue;
    return {
      ok: true,
      tier: outcome.tier,
      label: outcome.label,
      endpoint: outcome.endpoint,
      models: outcome.models,
      attempts,
      reason: null,
    };
  }

  return {
    ok: false,
    tier: null,
    label: "",
    endpoint: null,
    models: [],
    attempts,
    reason: buildFailureReason(attempts),
  };
}

/** E: a clear, actionable message — never a bare "unreachable". */
function buildFailureReason(attempts: OllamaRouteAttempt[]): string {
  if (attempts.length === 0) {
    return (
      "No Ollama endpoint configured. Set OLLAMA_LAN_URL to your PC's home-network " +
      "address and/or OLLAMA_TAILSCALE_URL to its Tailscale hostname so LiTT can " +
      "reach it from anywhere."
    );
  }
  const detail = attempts.map((a) => `${a.label} (${a.endpoint}): ${a.error}`).join("; ");
  const triedTailscale = attempts.some((a) => a.tier === "tailscale");
  const hint = triedTailscale
    ? "If you're away from home Wi-Fi, confirm Tailscale is running on both this " +
      "device and the PC (`tailscale status` on each) and that OLLAMA_TAILSCALE_URL " +
      "matches the PC's Tailscale hostname/IP."
    : "Set OLLAMA_TAILSCALE_URL to the PC's Tailscale hostname/IP to reach it " +
      "when you're away from the home network.";
  return `Ollama unreachable on every configured route — ${detail}. ${hint}`;
}
