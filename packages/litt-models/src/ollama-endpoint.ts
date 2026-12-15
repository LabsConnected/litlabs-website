/**
 * The ONE canonical Ollama endpoint resolver.
 *
 * Every code path that needs to know where Ollama lives — local lane probing,
 * provider discovery, /api/tags, ModelRuntime, provider transport, health
 * checks, diagnostics — MUST call this function. No other module should
 * hardcode `localhost:11434` or invent its own env-var precedence.
 *
 * Env-var precedence (highest → lowest):
 *   1. LITT_OLLAMA_URL   — LiTT canonical override (full URL or bare host:port)
 *   2. OLLAMA_HOST_PC    — LiTT cross-device/LAN override (for example Termux → PC)
 *   3. OLLAMA_HOST       — Ollama host setting (full URL or bare host:port)
 *   4. OLLAMA_BASE_URL   — compatibility alias (full URL or bare host:port)
 *
 * Only when none of these are set does the resolver default to
 * `http://localhost:11434`.
 *
 * Design rules:
 *   - Never reads process.env directly. The caller passes an env getter.
 *   - Bare host:port (e.g. `192.168.0.77:11434`) is normalized to
 *     `http://192.168.0.77:11434`.
 *   - Trailing slashes are stripped.
 *   - A bare scheme like `http://` without a host is treated as unset.
 */

/** The default Ollama endpoint when no env var is configured. */
export const DEFAULT_OLLAMA_URL = "http://localhost:11434";

/**
 * Env-var names checked, in priority order. Exported for tests and
 * diagnostics so callers can verify which variable was honoured.
 */
export const OLLAMA_ENDPOINT_ENV_VARS = [
  "LITT_OLLAMA_URL",
  "OLLAMA_HOST_PC",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
] as const;

/** The env-getter signature — matches the EnvAccessor from discovery.ts
 * without creating a circular import.
 */
export type EnvGetter = (key: string) => string | undefined;

/** Normalize a raw endpoint value into a full URL.
 *
 * - `undefined` / empty / whitespace-only → `null` (treat as unset)
 * - `http://host:port` or `https://host:port` → strip trailing slashes
 * - `host:port` → prepend `http://`
 * - `http://` alone → `null` (no host, treat as unset)
 */
export function normalizeOllamaEndpoint(raw: string | undefined): string | null {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed || /[\s\\?#@]/.test(trimmed)) return null;

  // Bare unspecified IPv6 — a bind address, not a connect target.
  if (trimmed === "::" || trimmed === "[::]") return "http://[::1]:11434";

  const hasScheme = /^https?:\/\//i.test(trimmed);
  // Bare endpoints must be host[:port], including bracketed IPv6. Only
  // explicit URLs may carry a reverse-proxy path prefix.
  if (!hasScheme && !/^(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?$/i.test(trimmed)) {
    return null;
  }
  if (/^https?$/i.test(trimmed)) return null;

  try {
    const url = new URL(hasScheme ? trimmed : `http://${trimmed}`);
    if (!url.hostname || url.port === "0") return null;
    // An unspecified bind address is not a connect target: OLLAMA_HOST
    // is commonly a server bind (0.0.0.0 / ::), which is not connectable
    // — normalize it to loopback so a copied server config still works.
    if (url.hostname === "0.0.0.0") {
      url.hostname = "127.0.0.1";
    } else if (url.hostname === "[::]") {
      url.hostname = "[::1]";
    }
    // Schemeless host without a port inherits Ollama's own OLLAMA_HOST
    // semantics: the port defaults to 11434, not the URL's implicit 80.
    // Explicit http(s):// URLs keep whatever the URL declares — a
    // reverse-proxy https://host/path must not gain :11434.
    if (!hasScheme && url.port === "") {
      url.port = "11434";
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Resolve the Ollama base URL (no path suffix).
 *
 * Returns the full base URL, e.g. `http://192.168.0.77:11434`.
 * Falls back to `DEFAULT_OLLAMA_URL` (`http://localhost:11434`) when
 * no env var is set.
 *
 * @param getEnv  Env getter (e.g. `envAccessorFromProcess().get` or `(k) => process.env[key]`).
 * @param override  Optional explicit override (skips env resolution). Used by tests
 *                  and by callers that already have the endpoint.
 */
function resolveStrictEndpoint(
  getEnv: EnvGetter,
  override?: string,
): string {
  const allowed = resolveOllamaRouteCandidates(getEnv);

  if (override !== undefined) {
    const normalized = normalizeOllamaEndpoint(override);
    const match = allowed.find((candidate) => candidate.endpoint === normalized);
    if (!match) {
      throw new Error("Strict Ollama routing: endpoint override is not permitted.");
    }
    return match.endpoint;
  }

  if (allowed.length === 0) {
    throw new Error("Strict Ollama routing: no permitted endpoint configured.");
  }

  return allowed[0].endpoint;
}

export function resolveOllamaEndpoint(
  getEnv: EnvGetter,
  override?: string,
): string {
  if (getEnv("OLLAMA_ROUTE_STRICT") === "1") {
    return resolveStrictEndpoint(getEnv, override);
  }
  if (override) {
    const normalized = normalizeOllamaEndpoint(override);
    if (normalized) return normalized;
  }

  for (const key of OLLAMA_ENDPOINT_ENV_VARS) {
    const raw = getEnv(key);
    const normalized = normalizeOllamaEndpoint(raw);
    if (normalized) return normalized;
  }

  return DEFAULT_OLLAMA_URL;
}

/** Resolve the Ollama `/api/tags` URL (for model discovery + health checks). */
export function resolveOllamaTagsUrl(
  getEnv: EnvGetter,
  override?: string,
): string {
  return `${resolveOllamaEndpoint(getEnv, override)}/api/tags`;
}

/** Resolve the Ollama `/api/chat` URL (for chat completions). */
export function resolveOllamaChatUrl(
  getEnv: EnvGetter,
  override?: string,
): string {
  return `${resolveOllamaEndpoint(getEnv, override)}/api/chat`;
}

/** Resolve the Ollama OpenAI-compatible `/v1/chat/completions` URL.
 *
 * Ollama exposes an OpenAI-compatible endpoint at `/v1/chat/completions`.
 * The CLI's `openAiCompatibleLocalEndpoint()` uses this for the
 * OpenAI-compatible adapter path.
 */
export function resolveOllamaOpenAiChatUrl(
  getEnv: EnvGetter,
  override?: string,
): string {
  return `${resolveOllamaEndpoint(getEnv, override)}/v1/chat/completions`;
}

/** Diagnostic helper: which env var was actually honoured?
 *
 * Returns the first env-var name that produced a valid endpoint, or
 * `"default"` if none were set.
 */
export function ollamaEndpointSource(
  getEnv: EnvGetter,
  override?: string,
): string {
  if (override) {
    const normalized = normalizeOllamaEndpoint(override);
    if (normalized) return "override";
  }

  for (const key of OLLAMA_ENDPOINT_ENV_VARS) {
    const raw = getEnv(key);
    if (normalizeOllamaEndpoint(raw)) return key;
  }

  return "default";
}

/** Which tier of the network a candidate endpoint belongs to. */
export type OllamaRouteTier = "local" | "lan" | "tailscale";

/** The label LiTT displays for the active route. */
export const OLLAMA_ROUTE_LABELS: Record<OllamaRouteTier, string> = {
  local: "LOCAL OLLAMA",
  lan: "LAN OLLAMA",
  tailscale: "TAILSCALE OLLAMA",
};

/** Label shown when execution falls through to LiTT's remote/cloud lane. */
export const REMOTE_LITT_LABEL = "REMOTE LITT";

export interface OllamaRouteCandidate {
  tier: OllamaRouteTier;
  label: string;
  endpoint: string;
}

/** Env vars this module reads, exported for tests and diagnostics. */
export const OLLAMA_ROUTE_ENV_VARS = {
  override: "LITT_OLLAMA_URL",
  order: "OLLAMA_ROUTE_ORDER",
  local: "OLLAMA_LOCAL_URL",
  lan: "OLLAMA_LAN_URL",
  lanLegacy: ["OLLAMA_HOST_PC", "OLLAMA_HOST", "OLLAMA_BASE_URL"],
  tailscale: "OLLAMA_TAILSCALE_URL",
} as const;

/** Every tier, in the desktop default order — also the validation list. */
const ALL_TIERS: OllamaRouteTier[] = ["local", "lan", "tailscale"];

/** Termux's fixed install prefix; Android also exports ANDROID_ROOT. */
const TERMUX_PREFIX_RE = /^\/data\/data\/com\.termux(?:\/|$)/;

/**
 * Is this process running on Android/Termux?
 *
 * Reads the injected env rather than process.platform (Termux reports
 * "linux"), so callers keep the pure getEnv contract.
 */
function isAndroidHost(getEnv: EnvGetter): boolean {
  if (TERMUX_PREFIX_RE.test(getEnv("PREFIX") ?? "")) return true;
  return Boolean(getEnv("ANDROID_ROOT") || getEnv("ANDROID_DATA"));
}

/**
 * Default probe order for this host.
 *
 * Desktop: this machine's Ollama first — it is the fastest route and the
 * model is already local.
 *
 * Android/Termux: the PC over Tailscale first. The phone's own Ollama is
 * a small (1–2B) model that competes with the OS for RAM and heats the
 * device; the PC's daemon is the intended inference host for the CLI.
 * Phone-local inference stays a candidate — an optional fallback when the
 * PC is unreachable — it is simply no longer preferred. That keeps the
 * thermal/memory guards (pocket-ai-guard, litt-heavy, the Ollama load
 * gate) meaningful instead of triggering on every request.
 *
 * OLLAMA_ROUTE_ORDER always overrides this.
 */
function defaultTierOrder(getEnv: EnvGetter): OllamaRouteTier[] {
  return isAndroidHost(getEnv)
    ? ["tailscale", "lan", "local"]
    : ["local", "lan", "tailscale"];
}

/**
 * Tier order requested via OLLAMA_ROUTE_ORDER — a comma-separated list of
 * tier names ("tailscale,lan,local"). Listed tiers are probed first, in
 * the given order; tiers not mentioned keep their default relative order
 * and are appended after, so a partial order can never disable a route
 * the caller still configured. Unrecognized tokens are ignored, and an
 * unusable value falls back to the default order entirely.
 */
function resolveTierOrder(getEnv: EnvGetter): OllamaRouteTier[] {
  const raw = getEnv(OLLAMA_ROUTE_ENV_VARS.order)?.trim();
  const strict = getEnv("OLLAMA_ROUTE_STRICT") === "1";
  const fallback = defaultTierOrder(getEnv);
  if (!raw) return strict ? [] : fallback;
  const wanted = raw
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token): token is OllamaRouteTier =>
      ALL_TIERS.includes(token as OllamaRouteTier),
    );
  if (wanted.length === 0) return strict ? [] : fallback;
  const unique = [...new Set(wanted)];
  if (strict) return unique;
  return [...unique, ...fallback.filter((tier) => !unique.includes(tier))];
}

/**
 * Build the ordered list of endpoints to try.
 *
 * Pure and synchronous — no network I/O. Duplicate endpoints across
 * tiers (e.g. LAN and Tailscale vars pointed at the same host) are
 * collapsed to their first, highest-priority occurrence so a route is
 * never probed twice.
 */
function isStrictRemoteEndpoint(
  tier: OllamaRouteTier,
  endpoint: string,
): boolean {
  const host = new URL(endpoint).hostname;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;

  const octets = host.split(".").map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return false;

  const [a, b] = octets;

  if (tier === "tailscale") {
    return a === 100 && b >= 64 && b <= 127;
  }

  if (tier === "lan") {
    return a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168);
  }

  return false;
}

/**
 * Which network tier an endpoint address belongs to.
 *
 * A pinned override used to be labelled "local" unconditionally, so a
 * phone pinned to its PC reported "LOCAL OLLAMA http://100.x" — the route
 * that was actually serving requests was mislabelled on every surface
 * that prints the lane (cockpit header, `litt services`, receipts). The
 * address is the truth, so classify from it.
 */
export function ollamaEndpointTier(endpoint: string): OllamaRouteTier {
  let host: string;
  try {
    host = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "local";
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return "local";
  const octets = host.split(".").map(Number);
  if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = octets;
    // Tailscale hands out 100.64.0.0/10 (CGNAT) addresses.
    if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  }
  return "lan";
}

export function resolveOllamaRouteCandidates(getEnv: EnvGetter): OllamaRouteCandidate[] {
  const override = normalizeOllamaEndpoint(getEnv(OLLAMA_ROUTE_ENV_VARS.override));
  const strict = getEnv("OLLAMA_ROUTE_STRICT") === "1";
  if (override && !strict) {
    const tier = ollamaEndpointTier(override);
    return [{ tier, label: OLLAMA_ROUTE_LABELS[tier], endpoint: override }];
  }

  const seen = new Set<string>();
  const candidates: OllamaRouteCandidate[] = [];

  const push = (tier: OllamaRouteTier, endpoint: string | null) => {
    if (!endpoint || seen.has(endpoint)) return;
    if (strict && tier !== "local" && !isStrictRemoteEndpoint(tier, endpoint)) return;
    seen.add(endpoint);
    candidates.push({ tier, label: OLLAMA_ROUTE_LABELS[tier], endpoint });
  };

  const endpoints: Record<OllamaRouteTier, string | null> = {
    local: normalizeOllamaEndpoint(getEnv(OLLAMA_ROUTE_ENV_VARS.local)) ?? DEFAULT_OLLAMA_URL,
    lan:
      normalizeOllamaEndpoint(getEnv(OLLAMA_ROUTE_ENV_VARS.lan)) ??
      (strict ? null :
      OLLAMA_ROUTE_ENV_VARS.lanLegacy.reduce<string | null>(
        (found, key) => found ?? normalizeOllamaEndpoint(getEnv(key)),
        null,
      )),
    tailscale: normalizeOllamaEndpoint(getEnv(OLLAMA_ROUTE_ENV_VARS.tailscale)),
  };

  for (const tier of resolveTierOrder(getEnv)) push(tier, endpoints[tier]);

  if (strict && getEnv(OLLAMA_ROUTE_ENV_VARS.override)?.trim()) {
    return candidates.filter((candidate) => candidate.endpoint === override);
  }

  return candidates;
}
