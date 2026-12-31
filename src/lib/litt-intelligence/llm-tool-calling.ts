/**
 * LLM Tool Calling — provider-neutral structured tool/function calling.
 *
 * Autonomous mutations require native structured tool calling.
 * Models without reliable tool calling are limited to conversation/PLAN
 * or routed to a capable provider.
 *
 * This module:
 *   1. Converts LiTT tool definitions to the OpenAI-compatible
 *      function-calling format shared by OpenRouter, Groq, Mistral,
 *      Cloudflare Workers AI, Ollama (/v1), and OpenAI-compatible BYOK.
 *   2. Routes each request through the Basic provider registry — an ordered
 *      plan of eligible providers filtered by cost policy, capabilities,
 *      credentials, and circuit-breaker health.
 *   3. Parses tool_calls / functionCall parts from the response.
 *   4. Formats tool results for feeding back to the LLM.
 *
 * The canonical transcript (LLMMessage) carries BOTH wire encodings
 * (OpenAI-style tool_calls/tool_call_id AND Gemini parts), so a provider
 * failover mid-conversation never loses completed tool calls — the next
 * provider receives the full normalized history including tool results.
 *
 * No text-parsed fake tool calls. If the model doesn't return structured
 * tool_calls, there are no tool calls.
 */

import "server-only";

import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import { findToolCallMarkup, hasToolCallEnvelope, recoverTextToolCalls, stripEnvelopeMarkup, stripToolCallMarkupText } from "./tool-call-markup";
import { designFromBrief } from "./brief-design";
import { extractExactHeroHeadline } from "./headline-edit";
import {
  sectionsFromBrief,
  refusedSectionsFromBrief,
  userConstraintsFromBrief,
  sectionMatchesRefused,
  requestedGalleryPhotoCount,
} from "./brief-sections";
import { formFieldsFromBrief } from "./brief-form-fields";
import { packDemoServiceItem } from "./site-compose";
import { extractBriefServices, genericServiceDescription, serviceTokens } from "./brief-services";
import { PETS_ANIMALS_PACK } from "./topic-packs/pets-animals";
import { validateToolCallArgs } from "@litt/agent-core";
import { SITE_URL } from "@/lib/siteConfig";
import { logLLMCall, type LLMCallMetadata } from "@/lib/evals/braintrust";
import { wrapUntrustedToolResult } from "./untrusted-content";
import {
  planBasicRoutes,
  getProviderHealth,
  recordProviderSuccess,
  recordProviderFailure,
  recordModelFailure,
  recordModelSuccess,
  isModelCoolingDown,
  classifyHttpFailure,
  classifyThrownFailure,
  parseRetryAfterMs,
  resolveBasicOllamaEndpoint,
  ProviderAttemptError,
  type FailureClass,
  type PlannedProvider,
  type ProviderFailure,
  type RouteRequirements,
} from "./provider-registry";
import { findModelRecord, recordModelAttemptOutcome } from "./model-registry";
import { ollamaContextTokens, estimateOllamaPromptTokens, preferredLocalToolModel } from "./ollama-shared";

// ─── Types ────────────────────────────────────────────────────────

export interface ToolDefinition {
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCallRequest {
  toolCallId: string;
  toolId: string;
  inputs: Record<string, unknown>;
}

export interface ToolCallResult {
  toolCallId: string;
  toolId: string;
  result: unknown;
  success: boolean;
  error?: string;
}

/** Safe provider response-shape evidence. Values and file contents are never recorded. */
export interface ProviderResponseShape {
  contentType: string;
  contentLength: number;
  messageKeys: string[];
  toolCalls: Array<{
    name: string;
    idPresent: boolean;
    argumentsJsonValid: boolean;
    argumentKeys: string[];
    argumentLength: number;
  }>;
}

export interface LLMToolCallResponse {
  text: string;
  toolCalls: ToolCallRequest[];
  finishReason: string;
  model: string;
  /** Provider-reported token usage (OpenAI `usage` block / Ollama eval
   *  counts). Lets diagnostics separate prefill from generation cost. */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    promptEvalMs?: number;
    evalMs?: number;
  };
  /** Provider that produced this response (e.g. "gemini", "openrouter"). */
  provider?: string;
  /** Redacted shape evidence for diagnosing provider/tool protocol failures. */
  responseShape?: ProviderResponseShape;
  /** Raw Gemini parts preserved for subsequent conversation rounds (thought signatures, ids). */
  rawParts?: GeminiPart[];
}

/** Normalized conversation message. Supports both OpenAI-compatible and Gemini serialization. */
export type LLMMessage = {
  role: "user" | "assistant" | "tool";
  content: string;
  /**
   * Provenance marker (coordination fix, 2026-11-26): "internal"
   * marks a message the LOOP ITSELF injected as role "user" —
   * continuation nudges, guard messages, quality/repair prompts —
   * as opposed to the customer's own words, which carry no marker.
   * Before this marker the two were indistinguishable, including in
   * pausedMessages snapshots, so downstream machinery (the R7
   * instruction-leakage check) could not tell customer instructions
   * from execution text. Internal content is never customer
   * content: it earns no quoted-content exemption anywhere, and its
   * appearance in generated site files is always a leak. The marker
   * is our metadata only — provider serializers build fresh message
   * objects and never forward it.
   */
  origin?: "internal";
  /**
   * Optional image attachments for vision-capable calls: data URLs or
   * remote https URLs (uploaded attachments). Serialized as Gemini
   * inlineData (data URLs) or fileData (remote URLs) parts, or OpenAI
   * image_url content parts. Only honored when the call requests
   * vision (requireVision).
   */
  images?: string[];
  /** Gemini-specific raw model parts preserved for subsequent turns. */
  parts?: GeminiPart[];
  /** OpenAI-compatible assistant tool_calls for multi-turn tool use. */
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  /** OpenAI-compatible tool result correlation id. */
  tool_call_id?: string;
};

// ─── OpenAI-compatible tool format ────────────────────────────────
// Shared by OpenRouter, Groq, Mistral, Cloudflare Workers AI, Ollama /v1,
// and OpenAI-compatible BYOK endpoints. The OpenRouter names are kept for
// backwards compatibility with existing exports and tests.

interface OpenRouterTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenRouterContentPart {
  type: "text" | "image_url";
  text?: string;
  image_url?: { url: string };
}

interface OpenRouterMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenRouterContentPart[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

function toOpenRouterMessage(
  m: LLMMessage,
  strictToolCallIds?: Map<string, string>,
): OpenRouterMessage {
  const om: OpenRouterMessage = { role: m.role, content: m.content };
  if (m.images && m.images.length > 0) {
    const parts: OpenRouterContentPart[] = [{ type: "text", text: m.content }];
    for (const image of m.images) {
      parts.push({ type: "image_url", image_url: { url: image } });
    }
    om.content = parts;
  }
  if (m.tool_calls) {
    om.tool_calls = m.tool_calls.map((tc) => ({
      ...tc,
      id: strictToolCallIds?.get(tc.id) ?? tc.id,
    }));
  }
  if (m.tool_call_id) {
    om.tool_call_id = strictToolCallIds?.get(m.tool_call_id) ?? m.tool_call_id;
  }
  return om;
}

/**
 * Cloudflare Workers AI rejects tool_call ids outside [A-Za-z0-9] and
 * expects length 9 (prod-verified 400 on staging iter-3, run 42751987160:
 * "Tool call id was 44-mcs4r1 but must be a-z, A-Z, 0-9, with a length
 * of 9"). LiTT transcript ids come from provider responses and synthetic
 * fallbacks ("gemini-…-…", "call_…", "44-mcs4r1") and routinely contain
 * hyphens/underscores/over-length runs. When a route declares
 * strictToolCallIds, ids are normalized per request to a deterministic
 * 9-char [a-z0-9] value so the assistant tool_calls and tool
 * tool_call_id sides of the transcript stay correlated.
 */
const PROVIDER_TOOL_CALL_ID_STRICT = /^[A-Za-z0-9]{9}$/;

function fnv1a36(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Map every tool-call id in the transcript to a wire-safe id for
 *  strict-id providers. Ids already matching the constraint pass through
 *  verbatim (keeps cross-provider history stable); collisions between a
 *  compliant literal and a generated id are resolved by re-hashing. */
function buildStrictToolCallIdMap(messages: LLMMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  const raws: string[] = [];
  for (const m of messages) {
    for (const tc of m.tool_calls ?? []) {
      if (typeof tc.id === "string" && tc.id) raws.push(tc.id);
    }
    if (typeof m.tool_call_id === "string" && m.tool_call_id) raws.push(m.tool_call_id);
  }
  for (const raw of raws) {
    if (map.has(raw)) continue;
    if (PROVIDER_TOOL_CALL_ID_STRICT.test(raw) && !used.has(raw)) {
      map.set(raw, raw);
      used.add(raw);
      continue;
    }
    let sanitized = "";
    for (let salt = 0; ; salt++) {
      sanitized = fnv1a36(salt === 0 ? raw : `${raw}#${salt}`)
        .padStart(9, "0")
        .slice(-9);
      if (!used.has(sanitized)) break;
    }
    used.add(sanitized);
    map.set(raw, sanitized);
  }
  return map;
}

export function toOpenRouterTools(tools: ToolDefinition[]): OpenRouterTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.id.replace(/\./g, "_"),
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

/**
 * Build a reverse map from OpenAI-compatible function names back to original tool IDs.
 * Function names replace dots with underscores (project.scan → project_scan),
 * which is lossy for tools that use underscores natively (search_code → search_code).
 * This map lets us recover the original ID without guessing.
 */
export function buildToolIdReverseMap(tools: ToolDefinition[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of tools) {
    const openRouterName = tool.id.replace(/\./g, "_");
    map.set(openRouterName, tool.id);
  }
  return map;
}

export function toToolDefinitionId(openRouterName: string): string {
  return openRouterName.replace(/_/g, ".");
}

// ─── Gemini API types (local so we can use raw fetch and still have safety) ───

type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters: {
    type: typeof SchemaType.OBJECT;
    properties: Record<string, unknown>;
    required: string[];
  };
};

export type GeminiPart = {
  text?: string;
  /** Image input for vision calls (Gemini inlineData part). */
  inlineData?: { mimeType: string; data: string };
  /** Remote image input for vision calls (Gemini fileData part). */
  fileData?: { mimeType: string; fileUri: string };
  functionCall?: { id?: string; name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: unknown };
  thoughtSignature?: string;
};

type GeminiCandidate = {
  content?: { parts?: GeminiPart[] };
  finishReason?: string;
};

type GeminiGenerateContentResponse = {
  candidates?: GeminiCandidate[];
};

// ─── Deadline / timeout plumbing ──────────────────────────────────

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const GROQ_BASE = "https://api.groq.com/openai/v1";
const MISTRAL_BASE = "https://api.mistral.com/v1";
const OPENAI_BASE = "https://api.openai.com/v1";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Race an in-flight provider promise against a wall-clock timeout and an
 * external abort signal. Deterministically settles in every path (timeout,
 * abort, success, throw) and cleans up the timer and external listener.
 *
 * @param label - Used in timeout/upstream errors so logs show which provider aborted.
 * @param externalSignal - Optional upstream/client AbortSignal to propagate.
 */
async function raceProviderAttempt<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) {
    throw new UpstreamAbortError(label);
  }

  let onExternalAbort: (() => void) | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const externalAbortPromise = new Promise<never>((_, reject) => {
    onExternalAbort = () => reject(new UpstreamAbortError(label));
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  });
  externalAbortPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new ProviderTimeoutError(label, timeoutMs)), timeoutMs);
  });
  timeoutPromise.catch(() => {}); // avoid unhandled rejection when the attempt wins

  try {
    return await Promise.race([promise, timeoutPromise, externalAbortPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (onExternalAbort) {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Race a `fetch` against a wall-clock timeout and an external abort signal.
 * The underlying HTTP request is actually cancelled via AbortController, not
 * just raced, and the controller/timer/listener are cleaned up in every path.
 */
/** Lazy singleton dispatcher for local Ollama calls only.
 *
 *  Non-streaming local inference (`stream:false`) means Ollama holds response
 *  headers until generation completes — on CPU-bound hardware a single turn
 *  can legitimately exceed undici's default 300s `headersTimeout`, which kills
 *  the socket as a `network` failure regardless of the app-level
 *  `OLLAMA_TIMEOUT_MS` budget. This dispatcher lifts ONLY the header wait;
 *  connect/body/keep-alive defaults are unchanged and the AbortController
 *  timeout below remains the real deadline (plus upstream cancellation).
 *  Remote providers never see this dispatcher — their socket defaults stand. */
let _ollamaDispatcher: Dispatcher | undefined;
function ollamaDispatcher(): Dispatcher {
  if (!_ollamaDispatcher) {
    _ollamaDispatcher = new Agent({ headersTimeout: 0 });
  }
  return _ollamaDispatcher;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal,
  dispatcher?: Dispatcher,
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw new UpstreamAbortError(label);
  }

  const controller = new AbortController();
  let onExternalAbort: (() => void) | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const externalAbortPromise = new Promise<never>((_, reject) => {
    onExternalAbort = () => {
      controller.abort();
      reject(new UpstreamAbortError(label));
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  });
  externalAbortPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new ProviderTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {}); // avoid unhandled rejection when fetch wins

  try {
    // A custom dispatcher must pair with undici's own fetch — Node's bundled
    // global fetch rejects dispatchers built by a different undici version
    // (UND_ERR_INVALID_ARG: invalid onRequestStart method). Remote providers
    // stay on global fetch; only explicitly-dispatched (local) calls use
    // undiciFetch.
    const fetchPromise = dispatcher
      ? undiciFetch(url, {
          ...init,
          signal: controller.signal,
          dispatcher,
        } as Parameters<typeof undiciFetch>[1])
      : fetch(url, { ...init, signal: controller.signal });
    return (await Promise.race([fetchPromise, timeoutPromise, externalAbortPromise])) as Response;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (onExternalAbort) {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

// ─── Deadline / timeout constants ────────────────────────────────
/** Cleanup margin reserved after every provider attempt for stream finalization,
 *  tool-event emission, and controller cleanup. */
const CLEANUP_MARGIN_MS = 1_000;
/** Fallback per-attempt cap when a route does not declare one. */
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
/**
 * Provider-advised 429 waits at or under this bound justify ONE in-place
 * retry of the same model instead of forfeiting the route — short enough
 * to fit inside a single call's deadline, long waits still route around.
 */
const MAX_IN_PLACE_429_WAIT_MS = 15_000;
/**
 * When route planning leaves ZERO providers only because every candidate is
 * inside a transient health cooldown, wait out the shortest remaining window
 * (bounded here) and re-plan once. A follow-up message sent seconds after a
 * build that ended on a 429 should ride out the rate-limit window rather
 * than fail the run on a temporary cooldown. Long cooldowns — daily quota
 * exhaustion carries provider-stated waits of hours — still fail fast.
 * Selection itself is untouched: eligibility, ordering, and capability
 * checks all re-run unchanged in the re-plan.
 */
const MAX_ZERO_ROUTE_COOLDOWN_WAIT_MS = 60_000;
/**
 * Headroom applied to the chars/4 input estimate before comparing it to a
 * model's context window. The estimate undercounts code/JSON-heavy
 * transcripts by ~14% (prod-verified: a request estimated at ~21.5K tokens
 * was rejected by Cloudflare at 24,001 actual — over by ONE token). 20%
 * keeps borderline requests off guaranteed-400 routes without materially
 * shrinking usable capacity.
 */
const CONTEXT_ESTIMATE_SAFETY_FACTOR = 1.2;

/**
 * Shortest positive remaining wait among providers excluded purely for a
 * health cooldown. Permanent exclusions (missing credentials, disabled by
 * config, capability gaps) never produce a wait — they cannot recover.
 */
function shortestHealthCooldownWaitMs(
  excluded: ReadonlyArray<{ provider: string; reason: string }>,
): number | null {
  let min: number | null = null;
  for (const e of excluded) {
    if (!e.reason.startsWith("health_cooldown")) continue;
    const until = getProviderHealth(e.provider).cooldownUntil;
    if (!until) continue;
    const wait = until - Date.now();
    if (wait > 0 && (min === null || wait < min)) min = wait;
  }
  return min;
}

/**
 * Canonical budget-exhaustion error.
 * Thrown when the agent's remaining deadline cannot accommodate another
 * provider attempt (including cleanup margin).
 * This is distinct from a provider 429 or timeout — the agent itself
 * has run out of time.
 */
export class AgentBudgetExhaustedError extends Error {
  constructor(
    public readonly remainingMs: number,
    public readonly reason: string,
  ) {
    super(
      `Agent budget exhausted: ${reason} (remaining ${Math.floor(remainingMs / 1000)}s)`,
    );
    this.name = "AgentBudgetExhaustedError";
  }
}

/**
 * Compute the bounded per-attempt timeout for a provider call.
 * Returns null if the remaining budget cannot accommodate the attempt.
 *
 * Formula: attemptTimeoutMs = Math.min(routeTimeoutMs, remainingMs - CLEANUP_MARGIN_MS)
 * If attemptTimeoutMs <= 0, the budget is exhausted.
 */
function computeAttemptTimeout(
  deadlineMs: number | undefined,
  maxTimeoutMs: number,
): number | null {
  if (!deadlineMs) return maxTimeoutMs; // no deadline → use max
  const remainingMs = deadlineMs - Date.now();
  const timeoutMs = Math.min(maxTimeoutMs, remainingMs - CLEANUP_MARGIN_MS);
  return timeoutMs > 0 ? timeoutMs : null;
}

function getGeminiKey(): string {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
}

let _genAI: GoogleGenerativeAI | null = null;
function getGenAI(): GoogleGenerativeAI | null {
  const key = getGeminiKey();
  if (!key) return null;
  if (!_genAI) _genAI = new GoogleGenerativeAI(key);
  return _genAI;
}

class ProviderTimeoutError extends Error {
  constructor(
    public readonly provider: string,
    public readonly timeoutMs: number,
  ) {
    super(`${provider} request timed out after ${timeoutMs}ms`);
    this.name = "ProviderTimeoutError";
  }
}

class UpstreamAbortError extends Error {
  constructor(public readonly provider: string) {
    super(`${provider} request aborted by upstream`);
    this.name = "UpstreamAbortError";
  }
}

// ─── Test seam: Gemini model factory override ──────────────────
// Tests can inject a mock model factory to exercise real Gemini
// timeout/failure behavior without hitting the network.
export type GeminiModelLike = {
  generateContent(
    request: Record<string, unknown>,
    requestOptions?: { timeout?: number; signal?: AbortSignal },
  ): Promise<{
    response: {
      functionCalls(): Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
      text(): string;
      candidates?: GeminiCandidate[];
    };
  }>;
};

let _geminiModelFactoryOverride: ((
  config: Record<string, unknown>,
) => GeminiModelLike) | null = null;

/** @internal Test-only seam to override the Gemini model factory. */
export function _setGeminiModelFactory(
  factory: ((config: Record<string, unknown>) => GeminiModelLike) | null,
): void {
  _geminiModelFactoryOverride = factory;
}

function createGeminiModel(config: Record<string, unknown>): GeminiModelLike {
  if (_geminiModelFactoryOverride) return _geminiModelFactoryOverride(config);
  const genAI = getGenAI();
  if (!genAI) {
    throw new ProviderAttemptError("gemini", "unknown", {
      class: "auth_invalid",
      scope: "provider",
      message: "GEMINI_API_KEY not set — cannot use Gemini route",
    });
  }
  return genAI.getGenerativeModel(config as unknown as Parameters<typeof genAI.getGenerativeModel>[0]) as unknown as GeminiModelLike;
}

/**
 * Convert LiTT tool definitions to Gemini FunctionDeclaration format.
 * Gemini expects parameters as a JSON schema with type, properties, required.
 */
export function toGeminiContent(m: LLMMessage): { role: "user" | "model"; parts: GeminiPart[] } {
  const parts: GeminiPart[] = [...(m.parts ?? [{ text: m.content }])];
  for (const image of m.images ?? []) {
    const parsed = parseImageDataUrl(image);
    if (parsed) {
      parts.push({ inlineData: parsed });
    } else if (/^https?:\/\//i.test(image.trim())) {
      // Uploaded attachments are remote https URLs (Supabase storage),
      // not data URLs. parseImageDataUrl returns null for them, and the
      // image used to be dropped silently — the model answered as if
      // no photo was sent (staging 2026-12-04 22:39 ET). Carry the URL
      // as a Gemini fileData part instead.
      parts.push({
        fileData: { mimeType: imageMimeTypeFromUrl(image), fileUri: image },
      });
    }
  }
  return {
    role: m.role === "assistant" ? "model" : "user",
    parts,
  };
}

/** Split a data URL into Gemini inlineData { mimeType, data }. Returns null for non-data URLs. */
function parseImageDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl.trim());
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

/**
 * Best-effort image MIME type for a remote image URL, derived from the
 * file extension (mirrors the upload route's extension map in
 * src/app/api/upload/route.ts). Gemini requires a mimeType on fileData
 * parts; a URL without a recognizable image extension falls back to
 * image/jpeg.
 */
function imageMimeTypeFromUrl(url: string): string {
  const path = url.split(/[?#]/)[0].toLowerCase();
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".heic")) return "image/heic";
  if (path.endsWith(".heif")) return "image/heif";
  if (path.endsWith(".avif")) return "image/avif";
  return "image/jpeg";
}

/**
 * Strip JSON-Schema keywords the Gemini API rejects in function declarations.
 *
 * The app passes tool input schemas (which may originate from MCP servers,
 * zod conversions, or hand-written definitions) straight through to
 * generativelanguage.googleapis.com. Google 400s the whole request on
 * keywords outside its Schema subset — observed in production 2026-09-30:
 * `Invalid JSON payload received. Unknown name "propertyNames" ...
 * Unknown name "additionalProperties" ...` on gemini-2.5-flash.
 *
 * This recursively removes the known-offending metadata keywords while
 * preserving the validation semantics Gemini does understand (type,
 * properties, required, items, enum, description, etc.). Removing
 * `additionalProperties`/`propertyNames` cannot break a call Google would
 * otherwise accept — it only drops constraints Google ignores anyway.
 */
const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  "additionalProperties",
  "propertyNames",
  "patternProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "$schema",
  "$id",
  "$defs",
  "definitions",
]);

export function sanitizeSchemaForGemini(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(sanitizeSchemaForGemini);
  }
  if (node === null || typeof node !== "object") {
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;
    out[key] = sanitizeSchemaForGemini(value);
  }
  return out;
}

function toGeminiFunctionDeclarations(tools: ToolDefinition[]): GeminiFunctionDeclaration[] {
  return tools.map((tool) => {
    const schema = tool.inputSchema as Record<string, unknown>;
    return {
      name: tool.id.replace(/\./g, "_"),
      description: tool.description,
      parameters: {
        type: SchemaType.OBJECT,
        properties: sanitizeSchemaForGemini(schema?.properties ?? {}) as Record<string, unknown>,
        required: ((schema?.required ?? []) as string[]),
      },
    } as GeminiFunctionDeclaration;
  });
}

/**
 * Normalize a seam/SDK generateContent result into the raw-response shape so
 * the shared parts/tool-call parsing path is identical for both transports.
 */
function normalizeGeminiModelResult(sdkResult: {
  response: {
    functionCalls(): Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
    text(): string;
    candidates?: GeminiCandidate[];
  };
}): GeminiGenerateContentResponse {
  const res = sdkResult.response;
  if (res.candidates) return { candidates: res.candidates };
  const parts: GeminiPart[] = [];
  let fcs: Array<{ id?: string; name: string; args?: Record<string, unknown> }> = [];
  try {
    fcs = res.functionCalls() ?? [];
  } catch {
    // No function calls in this response.
  }
  for (const fc of fcs) {
    parts.push({ functionCall: { id: fc.id, name: fc.name, args: fc.args ?? {} } });
  }
  let text = "";
  try {
    text = res.text();
  } catch {
    // No text in this response.
  }
  if (text) parts.push({ text });
  return { candidates: [{ content: { parts } }] };
}

// ─── Structured diagnostics ───────────────────────────────────────

/**
 * Emit a structured provider-routing diagnostic line. Fields are safe by
 * construction — provider/model/class/status/timings only, never headers,
 * request bodies, or secrets.
 */
function logRoute(event: string, fields: Record<string, unknown>): void {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.log(`[provider-router] ${event} ${parts} @ ${new Date().toISOString()}`);
}

// ─── Adapters ─────────────────────────────────────────────────────

interface AttemptRequest {
  systemPrompt: string;
  messages: LLMMessage[];
  tools: ToolDefinition[];
  toolIdMap: Map<string, string>;
  temperature?: number;
  maxTokens?: number;
  maxOutputTokensCeiling?: number;
  toolChoice?: "auto" | "required" | "none";
}

interface AttemptContext {
  timeoutMs: number;
  signal?: AbortSignal;
  secrets: { userApiKey?: string; byokBaseUrl?: string };
  /** Agent absolute deadline — local providers (Ollama) use it to bound
   *  cold-start model loads separately from the inference attempt. */
  deadlineMs?: number;
}

/** Why a (provider, model) pair cannot take this request, or null when it
 *  can. Shared by the attempt loop and the zero-attemptable-route check so
 *  both agree on exactly which routes are usable. */
type RouteModelSkipReason =
  | "model_cooldown"
  | "request_exceeds_route_token_ceiling"
  | "request_exceeds_model_context_window"
  | null;

function routeModelSkipReason(
  route: PlannedProvider,
  model: string,
  estimatedRequestTokens: number,
  contextAdjustedRequestTokens: number,
  contextWindow = route.contextWindows?.[model],
): RouteModelSkipReason {
  if (isModelCoolingDown(route.provider, model)) return "model_cooldown";
  if (
    route.requestTokenCeiling !== undefined &&
    estimatedRequestTokens > route.requestTokenCeiling
  ) {
    return "request_exceeds_route_token_ceiling";
  }
  if (contextWindow !== undefined && contextAdjustedRequestTokens > contextWindow) {
    return "request_exceeds_model_context_window";
  }
  return null;
}

const OUTPUT_LIMIT_FINISH_REASONS = new Set(["LENGTH", "MAX_TOKENS", "MAX_OUTPUT_TOKENS"]);

function hitOutputLimit(finishReason: unknown): boolean {
  return typeof finishReason === "string" && OUTPUT_LIMIT_FINISH_REASONS.has(finishReason.toUpperCase());
}

function toGeminiResponse(
  result: GeminiGenerateContentResponse,
  model: string,
  toolIdMap: Map<string, string>,
): LLMToolCallResponse {
  const parts: GeminiPart[] = result.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .filter((p) => typeof p.text === "string")
    .map((p) => p.text as string)
    .join("");
  const functionCallParts = parts.filter((p) => !!p.functionCall);

  const toolCalls: ToolCallRequest[] = functionCallParts.map((p) => {
    const fc = p.functionCall!;
    return {
      toolCallId: fc.id ?? `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      toolId: toolIdMap.get(fc.name) ?? toToolDefinitionId(fc.name),
      inputs: fc.args ?? {},
    };
  });

  return {
    text,
    toolCalls,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    model,
    provider: "gemini",
    rawParts: parts,
    responseShape: {
      contentType: "gemini_parts",
      contentLength: text.length,
      messageKeys: ["candidates", "content", "parts"],
      toolCalls: functionCallParts.map((p) => {
        const fc = p.functionCall!;
        return {
          name: fc.name,
          idPresent: typeof fc.id === "string" && fc.id.length > 0,
          argumentsJsonValid: true,
          argumentKeys: Object.keys(fc.args ?? {}),
          argumentLength: JSON.stringify(fc.args ?? {}).length,
        };
      }),
    },
  };
}

/**
 * Gemini generation config for tool-calling attempts.
 *
 * Gemini 2.5 models think by default with a DYNAMIC thinking budget, and
 * thought tokens are billed against maxOutputTokens. Unpartitioned, a
 * hard-thinking step can spend the entire output budget on thought and
 * return finishReason=MAX_TOKENS with zero visible parts — an "empty
 * completion" that fails the step over (observed 2026-12-05 on the agent
 * loop's approval-resume step: the pre-approval attempt succeeded, the
 * resume attempt empty-completed at MAX_TOKENS after ~10.5s, the
 * router's in-place bad_response retry repeated the identical
 * configuration and failed identically in ~3.2s, and with Gemini the
 * only vision route the run surfaced "all routes unavailable").
 * Partition the budget: cap thinking at a quarter of the output budget
 * (1024 at the agent loop's 4096), so the visible reply — the tool call
 * itself — always has room. 1024 sits inside every ladder model's
 * supported thinking range (2.5-flash 0–24576, 2.5-flash-lite
 * 512–24576), and the quarter share keeps the partition proportional
 * for smaller caller budgets.
 */
const MIN_VISIBLE_BUILD_OUTPUT_TOKENS = 256;

function geminiMinimumThinkingTokens(model?: string): number {
  // Flash-Lite rejects positive thinking budgets below 512.
  return model?.toLowerCase().includes("flash-lite") ? 512 : 0;
}

export function geminiGenerationConfig(req: {
  temperature?: number;
  maxTokens?: number;
  model?: string;
}): {
  temperature: number;
  maxOutputTokens: number;
  thinkingConfig: { thinkingBudget: number };
} {
  const maxOutputTokens = req.maxTokens ?? 4096;
  return {
    temperature: req.temperature ?? 0.15,
    maxOutputTokens,
    thinkingConfig: {
      thinkingBudget: Math.max(geminiMinimumThinkingTokens(req.model), Math.min(1024, Math.floor(maxOutputTokens / 4))),
    },
  };
}

/** Ceiling for the escalated MAX_TOKENS retry in attemptGemini — one
 *  doubling of any sane caller budget stays far under the 2.5 family's
 *  65k output limit. */
const GEMINI_MAX_OUTPUT_TOKENS_CAP = 32_768;

/**
 * The escalated retry body for an empty MAX_TOKENS completion: same
 * request, double the output budget. The thinking partition is
 * recomputed by geminiGenerationConfig, so the thinking cap holds and
 * the entire escalation lands on visible output. Returns null when the
 * current budget is already at the cap — nothing left to escalate.
 */
function escalateGeminiBody(
  body: Record<string, unknown>,
  req: AttemptRequest,
  model: string,
): Record<string, unknown> | null {
  const current = geminiGenerationConfig(req).maxOutputTokens;
  const escalated = Math.min(current * 2, req.maxOutputTokensCeiling ?? Infinity, GEMINI_MAX_OUTPUT_TOKENS_CAP);
  if (escalated <= current) return null;
  return {
    ...body,
    generationConfig: geminiGenerationConfig({
      temperature: req.temperature,
      maxTokens: escalated,
      model,
    }),
  };
}

/** Single Gemini generateContent attempt — bounded by ctx.timeoutMs and the
 *  upstream signal. No internal retries: 429s and timeouts route around the
 *  provider via the circuit breaker instead of sleeping inside the request. */
async function attemptGemini(
  model: string,
  req: AttemptRequest,
  ctx: AttemptContext,
): Promise<LLMToolCallResponse> {
  const minimumThinking = geminiMinimumThinkingTokens(model);
  if (minimumThinking > 0 && req.maxTokens !== undefined &&
    req.maxTokens < minimumThinking + MIN_VISIBLE_BUILD_OUTPUT_TOKENS) {
    throw new ProviderAttemptError("gemini", model, {
      class: "model_unavailable",
      scope: "model",
      message: "Gemini Flash-Lite output budget is too small for legal thinking and visible tool output",
    });
  }
  const key = getGeminiKey();
  if (!key && !_geminiModelFactoryOverride) {
    throw new ProviderAttemptError("gemini", model, {
      class: "auth_invalid",
      scope: "provider",
      message: "GEMINI_API_KEY not set",
    });
  }

  const contents = req.messages.map(toGeminiContent);
  const functionDeclarations = toGeminiFunctionDeclarations(req.tools);

  const body: Record<string, unknown> = {
    contents,
    systemInstruction: { role: "user", parts: [{ text: req.systemPrompt }] },
    generationConfig: geminiGenerationConfig({ ...req, model }),
  };
  if (functionDeclarations.length > 0) {
    body.tools = [{ functionDeclarations }];
    // Honor the caller's tool-choice contract. The OpenAI-compatible
    // adapter already sends tool_choice; the Gemini equivalent is
    // toolConfig.functionCallingConfig.mode. Without it a "required"
    // first step silently degrades to AUTO and the model can close the
    // turn in prose — observed 2026-10-29 on gemini-2.5-flash, where
    // execution-required runs opened with a text-only QUALITY-marker
    // reply and zero tool calls (the silent first-turn no-op).
    if (req.toolChoice) {
      body.toolConfig = {
        functionCallingConfig: {
          mode:
            req.toolChoice === "required"
              ? "ANY"
              : req.toolChoice === "none"
                ? "NONE"
                : "AUTO",
        },
      };
    }
  }

  // Test seam: when a model factory override is injected, calls route through
  // it instead of the raw HTTP request so tests can exercise the real
  // timeout/budget behavior without a network.
  const seamModel = _geminiModelFactoryOverride
    ? createGeminiModel({
        model,
        tools: functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined,
        toolConfig: body.toolConfig,
        generationConfig: body.generationConfig,
      })
    : null;

  const sendOnce = async (
    currentBody: Record<string, unknown>,
  ): Promise<GeminiGenerateContentResponse> => {
    try {
      if (seamModel) {
        const sdkResult = await raceProviderAttempt(
          seamModel.generateContent(
            { contents, systemInstruction: req.systemPrompt },
            { timeout: ctx.timeoutMs, signal: ctx.signal },
          ),
          ctx.timeoutMs,
          "Gemini direct",
          ctx.signal,
        );
        return normalizeGeminiModelResult(sdkResult);
      }
      const res = await fetchWithTimeout(
        `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": key,
          },
          body: JSON.stringify(currentBody),
        },
        ctx.timeoutMs,
        "Gemini direct",
        ctx.signal,
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new ProviderAttemptError(
          "gemini",
          model,
          classifyHttpFailure(res.status, errText, parseRetryAfterMs(res.headers, errText)),
        );
      }

      return (await res.json()) as GeminiGenerateContentResponse;
    } catch (err) {
      if (
        err instanceof ProviderAttemptError ||
        err instanceof UpstreamAbortError ||
        err instanceof AgentBudgetExhaustedError
      ) {
        throw err;
      }
      throw new ProviderAttemptError("gemini", model, classifyThrownFailure(err));
    }
  };

  let result = await sendOnce(body);

  if (!result.candidates?.length) {
    throw new ProviderAttemptError("gemini", model, {
      class: "bad_response",
      scope: "provider",
      message: "Gemini response contained no candidates",
    });
  }

  let parsed = toGeminiResponse(result, model, req.toolIdMap);
  if (!parsed.text.trim() && parsed.toolCalls.length === 0) {
    const finishReason = result.candidates[0]?.finishReason ?? "unknown";
    // MALFORMED_FUNCTION_CALL is a Gemini 2.5 decoder flake concentrated on
    // mode:ANY with large tool sets (observed in production 2026-11-02:
    // every build request empty-completed after ~19s). The vendor-recommended
    // recovery is a retry; re-issuing once with mode:AUTO leaves the forced
    // decoder path and is strictly no-worse — a prose-only reply still maps
    // to bad_response and fails over exactly as before.
    if (finishReason === "MALFORMED_FUNCTION_CALL" && req.toolChoice === "required") {
      const retryBody = {
        ...body,
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      };
      result = await sendOnce(retryBody);
      if (result.candidates?.length) {
        parsed = toGeminiResponse(result, model, req.toolIdMap);
      }
    }
  }
  if (hitOutputLimit(result.candidates?.[0]?.finishReason)) {
    // MAX_TOKENS with zero visible parts: the model's thinking spent the
    // output budget before any reply token was emitted. The thinking
    // partition in geminiGenerationConfig bounds this, but a step whose
    // visible reply alone exceeds the remaining budget lands here too —
    // and the router's bad_response retry would repeat the identical
    // configuration and fail identically (observed 2026-12-05: the
    // repeated failure cooled the only vision-capable model and killed
    // the run). Recover in place, once, with a doubled output budget —
    // the MALFORMED_FUNCTION_CALL retry above is the precedent, and the
    // escalation goes entirely to visible output because the thinking
    // cap is recomputed, not scaled. A still-empty escalated reply maps
    // to a non-retryable protocol failure for this model attempt.
    const retryBody = escalateGeminiBody(body, req, model);
    if (retryBody) {
      result = await sendOnce(retryBody);
      if (result.candidates?.length) {
        parsed = toGeminiResponse(result, model, req.toolIdMap);
      }
    }
    if (!result.candidates?.length || hitOutputLimit(result.candidates[0]?.finishReason)) {
      throw new ProviderAttemptError("gemini", model, {
        class: "tool_call_parse_failed",
        scope: "model",
        message: "Gemini completion hit its output limit after bounded recovery; no tool calls dispatched",
      });
    }
  }
  // Do not trust parseable content when Gemini classified the entire
  // candidate as malformed, including after either adjusted retry.
  if (result.candidates?.[0]?.finishReason === "MALFORMED_FUNCTION_CALL") {
    throw new ProviderAttemptError("gemini", model, {
      class: "tool_call_parse_failed",
      scope: "model",
      message: "Gemini reported MALFORMED_FUNCTION_CALL; no tool calls dispatched",
    });
  }
  // Candidates present but empty (no text, no function calls) — same
  // empty-payload failure class as the OpenAI-compatible parser; fail over
  // rather than returning "" to the agent loop.
  if (!parsed.text.trim() && parsed.toolCalls.length === 0) {
    throw new ProviderAttemptError("gemini", model, {
      class: "bad_response",
      scope: "model",
      message: `empty completion (finishReason=${result.candidates?.[0]?.finishReason ?? "unknown"})`,
    });
  }
  return normalizeTextToolCalls(parsed, req.tools, req.toolIdMap, "gemini", model);
}

/**
 * Canonical tool-call normalization boundary.
 *
 * A response whose text carries invocation-intent markup is handled in
 * exactly one of two ways:
 *
 *  1. RECOVERED — every markup span parses deterministically into a
 *     registered tool id plus schema-valid args. The calls are normalized
 *     into the canonical ToolCallRequest shape and appended to the
 *     response's toolCalls, so they execute through the same permission /
 *     approval / execution gateway as native structured calls. The markup
 *     is removed from the text so raw protocol never reaches the
 *     transcript. A recovered call that duplicates a native call in the
 *     same response is dropped — each call executes exactly once.
 *
 *  2. FAILED — the text shows invocation intent that cannot be fully
 *     normalized (malformed JSON, truncated envelope, unknown tool,
 *     schema-invalid args). That is a model-level protocol failure:
 *     throwing a model-scope attempt error fails the route over to a
 *     sibling model/provider, and if every route does this the run fails
 *     truthfully instead of completing with the raw markup persisted.
 *
 * Returns the (possibly augmented) parsed response, or throws.
 */
function normalizeTextToolCalls<T extends { text: string; toolCalls: ToolCallRequest[]; finishReason?: string }>(
  parsed: T,
  tools: ToolDefinition[],
  toolIdMap: Map<string, string>,
  provider: string,
  model: string,
): T {
  const knownIds = new Set(toolIdMap.values());
  const hit = findToolCallMarkup(parsed.text, knownIds);
  if (!hit) {
    // A response that carries tool-call envelope markup but no detectable
    // invocation is still a text-format tool attempt — the model reached
    // for the tool protocol instead of the structured channel (e.g.
    // `<dots_function_call>find ./src</dots_function_call>` amid prose).
    // Accepting it as a final answer silently drops the request: the run
    // completes with zero tool calls ("nothing was executed") and the
    // launch flow burns its one reprompt on the same dead end. Fail over
    // to a sibling model instead; when every route does this the run fails
    // truthfully via AllRoutesFailedError. Responses that already carry
    // native structured calls are unaffected — the envelope is stripped
    // from the text by the hygiene pass below.
    if (parsed.toolCalls.length === 0 && hasToolCallEnvelope(parsed.text)) {
      throw new ProviderAttemptError(provider, model, {
        class: "tool_call_parse_failed",
        scope: "model",
        message: "model emitted tool-call envelope markup with no parseable invocation",
      });
    }
    return parsed;
  }

  // A bare JSON envelope embedded mid-prose is a weak invocation signal —
  // the model may be narrating rather than invoking. It is NEVER recovered
  // into an executable call here; the hygiene pass strips it from the
  // visible text. (Text-only lanes fail on any detector hit via
  // findToolCallMarkup directly — that contract is unchanged.)
  if (hit.kind === "bare_json_mid_prose") {
    return parsed;
  }

  const recovery = recoverTextToolCalls(parsed.text, knownIds);

  // Intent detected but not fully recoverable — incompatible protocol.
  if (recovery.malformed || recovery.calls.length === 0) {
    throw new ProviderAttemptError(provider, model, {
      class: "tool_call_parse_failed",
      scope: "model",
      message: `model emitted text-format tool markup (${hit.kind}${hit.toolId ? ` for ${hit.toolId}` : ""}) that could not be safely normalized`,
    });
  }

  // Dedupe against native structured calls already on the response —
  // a model that emits both must not execute twice. Dedupe runs before
  // validation so a mangled text echo of a healthy native call cannot
  // sink the response.
  const nativeKeys = new Set(
    parsed.toolCalls.map((c) => `${c.toolId}::${JSON.stringify(c.inputs)}`),
  );
  const recoveredCalls = recovery.calls.filter(
    (c) => !nativeKeys.has(`${c.toolId}::${JSON.stringify(c.inputs)}`),
  );

  // Schema-validate each recovered call before it becomes executable.
  // An invalid-args call is still a protocol failure, not a guess.
  for (const call of recoveredCalls) {
    call.inputs = normalizeRecoveredInputs(call.inputs, tools.find((t) => t.id === call.toolId));
    // Required-arg check exempts args the executor resolves from trusted
    // server context (projectId from actionContext, sessionId from the
    // server-owned browser session, …): a model can never know them, a
    // model-supplied value is untrusted anyway, and native tool_calls skip
    // this schema pass entirely — requiring them here killed every
    // recovered files.write on the local small lane.
    const argError = validateToolCallArgs(
      call.toolId,
      call.inputs,
      tools.map((tool) => ({
        id: tool.id,
        name: tool.id,
        description: tool.description,
        inputSchema: schemaWithoutServerResolvedRequired(tool.inputSchema),
        readOnly: true,
      })),
    );
    if (argError) {
      throw new ProviderAttemptError(provider, model, {
        class: "tool_call_parse_failed",
        scope: "model",
        message: `recovered text call for ${call.toolId} has invalid arguments: ${argError}`,
      });
    }
  }

  const recovered = recoveredCalls.map((c, i) => ({
    toolCallId: `text-recovered-${i}`,
    toolId: c.toolId,
    inputs: c.inputs,
  }));

  return {
    ...parsed,
    text: recovery.residualText,
    toolCalls: [...parsed.toolCalls, ...recovered],
    finishReason: parsed.toolCalls.length + recovered.length > 0 ? "tool_calls" : parsed.finishReason,
  };
}

/**
 * Args the executor resolves from trusted server context — never trusted
 * from the model, so requiring them in recovered-call validation rejects
 * calls that would execute correctly (native calls skip this pass anyway).
 */
const SERVER_RESOLVED_ARGS = new Set([
  "projectId",
  "sessionId",
  "userId",
  "workspaceId",
  "conversationId",
]);

function schemaWithoutServerResolvedRequired(
  schema: ToolDefinition["inputSchema"],
): ToolDefinition["inputSchema"] {
  const s = schema as Record<string, unknown> | undefined;
  const required = s?.required;
  if (!Array.isArray(required) || !required.some((r) => SERVER_RESOLVED_ARGS.has(String(r)))) {
    return schema;
  }
  return {
    ...s,
    required: required.filter((r) => !SERVER_RESOLVED_ARGS.has(String(r))),
  } as ToolDefinition["inputSchema"];
}

/**
 * Canonicalize recovered input keys against the tool's declared schema:
 * an undeclared `snake_case` key maps to its declared `camelCase`
 * property (`project_id` → `projectId`). Renames happen only when the
 * camelCase target exists in the schema and is not already set — no
 * guessing, no overwriting real values.
 */
function normalizeRecoveredInputs(
  inputs: Record<string, unknown>,
  def: ToolDefinition | undefined,
): Record<string, unknown> {
  const props = (def?.inputSchema?.properties ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...inputs };
  for (const key of Object.keys(inputs)) {
    if (key in props || !key.includes("_")) continue;
    const camel = key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
    if (camel !== key && camel in props && !(camel in out)) {
      out[camel] = out[key];
      delete out[key];
    }
  }
  // Small models wrap scalar args in envelope objects —
  // `content: {type:"text", text:"<html>…"}` or `path: {value:"…"}` —
  // which then fail the registry's type validation at execution (the call
  // never starts). Unwrap to the declared scalar type; only single-key or
  // text-bearing envelopes so a genuinely complex arg is never mangled.
  for (const key of Object.keys(out)) {
    const declared = props[key] as { type?: string } | undefined;
    if (!declared || declared.type !== "string") continue;
    const v = out[key];
    if (typeof v === "string" || !v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string") out[key] = o.text;
    else if (typeof o.value === "string") out[key] = o.value;
    else if (typeof o.content === "string") out[key] = o.content;
  }
  return out;
}

/** Provider-specific connection details for the shared OpenAI-compatible adapter. */
function compatEndpointFor(
  route: PlannedProvider,
  secrets: AttemptContext["secrets"],
): { baseUrl: string; headers: Record<string, string> } {
  switch (route.provider) {
    case "openrouter": {
      const key = (process.env.OPENROUTER_API_KEY ?? "").trim();
      if (!key) {
        throw new ProviderAttemptError("openrouter", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "OPENROUTER_API_KEY not set",
        });
      }
      return {
        baseUrl: OPENROUTER_BASE,
        headers: {
          Authorization: `Bearer ${key}`,
          "HTTP-Referer": SITE_URL,
          "X-Title": "LiTT",
        },
      };
    }
    case "groq": {
      const key = process.env.GROQ_API_KEY ?? "";
      if (!key) {
        throw new ProviderAttemptError("groq", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "GROQ_API_KEY not set",
        });
      }
      return { baseUrl: GROQ_BASE, headers: { Authorization: `Bearer ${key}` } };
    }
    case "mistral": {
      const key = process.env.MISTRAL_API_KEY ?? "";
      if (!key) {
        throw new ProviderAttemptError("mistral", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "MISTRAL_API_KEY not set",
        });
      }
      return { baseUrl: MISTRAL_BASE, headers: { Authorization: `Bearer ${key}` } };
    }
    case "cloudflare": {
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
      const token = process.env.CLOUDFLARE_AI_API_TOKEN ?? "";
      if (!accountId || !token) {
        throw new ProviderAttemptError("cloudflare", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "Cloudflare Workers AI credentials not set",
        });
      }
      return {
        baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`,
        headers: { Authorization: `Bearer ${token}` },
      };
    }
    case "byok": {
      const key = secrets.userApiKey ?? "";
      if (!key) {
        throw new ProviderAttemptError("byok", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "BYOK requested without a user-supplied key",
        });
      }
      // User-specified openai-compatible endpoint or api.openai.com.
      const baseUrl = secrets.byokBaseUrl?.replace(/\/+$/, "") || OPENAI_BASE;
      return { baseUrl, headers: { Authorization: `Bearer ${key}` } };
    }
    case "openai": {
      // P1: Managed OpenAI — platform credential, NOT user BYOK.
      // Only reachable when allowLittPaidProviders=true (server-derived).
      const key = process.env.OPENAI_API_KEY ?? "";
      if (!key) {
        throw new ProviderAttemptError("openai", route.models[0] ?? "unknown", {
          class: "auth_invalid",
          scope: "provider",
          message: "OPENAI_API_KEY not set",
        });
      }
      return { baseUrl: OPENAI_BASE, headers: { Authorization: `Bearer ${key}` } };
    }
    default:
      throw new ProviderAttemptError(route.provider, route.models[0] ?? "unknown", {
        class: "bad_response",
        scope: "provider",
        message: `No OpenAI-compatible endpoint configured for provider ${route.provider}`,
      });
  }
}

function parseOpenAiCompatibleResponse(
  data: Record<string, unknown>,
  model: string,
  route: PlannedProvider,
  toolIdMap: Map<string, string>,
  tools: ToolDefinition[],
): LLMToolCallResponse {
  const choice = (data.choices as Array<Record<string, unknown>> | undefined)?.[0];
  if (!choice) {
    throw new ProviderAttemptError(route.provider, model, {
      class: "bad_response",
      scope: "provider",
      message: "No choices in response",
    });
  }

  const message = choice.message as Record<string, unknown> | undefined;
  const rawContent = message?.content;
  const text: string = typeof rawContent === "string" ? rawContent : "";
  const finishReason: string = (choice.finish_reason as string) ?? "stop";
  // A JSON object may already be syntactically valid when reasoning or
  // generation is cut off. Never dispatch any calls from that response.
  if (tools.length > 0 && hitOutputLimit(finishReason)) {
    throw new ProviderAttemptError(route.provider, model, {
      class: "tool_call_parse_failed",
      scope: "model",
      message: "Structured completion hit its output limit; no tool calls dispatched",
    });
  }
  if (message?.tool_calls != null && !Array.isArray(message.tool_calls)) {
    throw new ProviderAttemptError(route.provider, model, {
      class: "tool_call_parse_failed",
      scope: "model",
      message: "Malformed tool calls envelope; no tool calls dispatched",
    });
  }
  const rawToolCalls = (message?.tool_calls as Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>) ?? [];

  const responseShape: ProviderResponseShape = {
    contentType: Array.isArray(rawContent) ? "array" : typeof rawContent,
    contentLength: text.length,
    messageKeys: message ? Object.keys(message).sort() : [],
    toolCalls: rawToolCalls.map((raw) => {
      const rawArguments = raw?.function?.arguments;
      let parsedArguments: unknown = null;
      let argumentsJsonValid = false;
      if (typeof rawArguments === "string") {
        try {
          parsedArguments = JSON.parse(rawArguments);
          argumentsJsonValid = !!parsedArguments && typeof parsedArguments === "object" && !Array.isArray(parsedArguments);
        } catch {
          // The parser below keeps the call non-executable via schema validation.
        }
      }
      return {
        name: typeof raw?.function?.name === "string" ? raw.function.name : "",
        idPresent: typeof raw?.id === "string" && raw.id.length > 0,
        argumentsJsonValid,
        argumentKeys: argumentsJsonValid ? Object.keys(parsedArguments as Record<string, unknown>) : [],
        argumentLength: typeof rawArguments === "string" ? rawArguments.length : 0,
      };
    }),
  };

  if (responseShape.toolCalls.some((call) => !call.name || !call.argumentsJsonValid)) {
    throw new ProviderAttemptError(route.provider, model, {
      class: "tool_call_parse_failed",
      scope: "model",
      message: "Malformed or incomplete tool call arguments; no tool calls dispatched",
    });
  }
  const toolCalls: ToolCallRequest[] = rawToolCalls.map((raw) => {
    const rawName = typeof raw?.function?.name === "string" ? raw.function.name : "";
    const rawArguments = typeof raw?.function?.arguments === "string" ? raw.function.arguments : "";
    let inputs: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        inputs = parsed as Record<string, unknown>;
      }
    } catch {
      inputs = {};
    }
    return {
      toolCallId: raw.id ?? `native-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      toolId: toolIdMap.get(rawName) ?? toToolDefinitionId(rawName),
      inputs,
    };
  });

  // A well-formed completion with neither text nor tool calls is an empty
  // provider payload — a model failure, not a final answer. Failing over to
  // the next model/provider beats handing "" to the agent loop as if the
  // model had concluded. EXCEPT the single-model local route: Ollama has
  // nothing to fail over to, so a transient empty completion only burned
  // the sole candidate's model cooldown and killed every subsequent call
  // for 10 minutes — a model that stops with no text and no tool calls has
  // simply concluded its turn; let the agent loop see that.
  if (!text.trim() && toolCalls.length === 0) {
    if (route.provider === "ollama") {
      return { text: "", toolCalls: [], finishReason, model: (data.model as string) ?? model, provider: route.provider, responseShape };
    }
    throw new ProviderAttemptError(route.provider, model, {
      class: "bad_response",
      scope: "model",
      message: `empty completion (finish_reason=${finishReason})`,
    });
  }

  const normalized = normalizeTextToolCalls({ text, toolCalls, finishReason }, tools, toolIdMap, route.provider, model);

  const usage = data.usage as
    | { prompt_tokens?: number; completion_tokens?: number; prompt_eval_duration?: number; eval_duration?: number }
    | undefined;

  return {
    ...normalized,
    model: (data.model as string) ?? model,
    provider: route.provider,
    responseShape,
    usage: usage
      ? {
          promptTokens: usage.prompt_tokens,
          completionTokens: usage.completion_tokens,
          promptEvalMs: typeof usage.prompt_eval_duration === "number" ? Math.round(usage.prompt_eval_duration / 1e6) : undefined,
          evalMs: typeof usage.eval_duration === "number" ? Math.round(usage.eval_duration / 1e6) : undefined,
        }
      : undefined,
  };
}

/** Shared OpenAI-compatible chat/completions attempt for OpenRouter, Groq,
 *  Mistral, Cloudflare Workers AI, Ollama (/v1), and BYOK endpoints. */
async function attemptOpenAiCompatible(
  route: PlannedProvider,
  model: string,
  req: AttemptRequest,
  ctx: AttemptContext,
  endpoint: { baseUrl: string; headers: Record<string, string>; extraBody?: Record<string, unknown>; dispatcher?: Dispatcher },
): Promise<LLMToolCallResponse> {
  const openAiTools = toOpenRouterTools(req.tools);
  // Strict-id providers (Cloudflare Workers AI) get per-request normalized
  // tool_call ids — see buildStrictToolCallIdMap. Other routes serialize
  // transcript ids verbatim.
  const strictIds = route.strictToolCallIds === true
    ? buildStrictToolCallIdMap(req.messages)
    : undefined;
  const body: Record<string, unknown> = {
    model,
    stream: false,
    messages: [
      { role: "system", content: req.systemPrompt } as OpenRouterMessage,
      ...req.messages.map((m) => toOpenRouterMessage(m, strictIds)),
    ],
    temperature: req.temperature ?? 0.15,
    ...endpoint.extraBody,
  };

  if (req.maxTokens) body.max_tokens = req.maxTokens;
  if (openAiTools.length > 0) {
    body.tools = openAiTools;
    body.tool_choice = req.toolChoice ?? "auto";
  }

  const res = await fetchWithTimeout(
    `${endpoint.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...endpoint.headers,
      },
      body: JSON.stringify(body),
    },
    ctx.timeoutMs,
    route.provider,
    ctx.signal,
    endpoint.dispatcher,
  );

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderAttemptError(
      route.provider,
      model,
      classifyHttpFailure(res.status, txt, parseRetryAfterMs(res.headers, txt)),
    );
  }

  const data = (await res.json()) as Record<string, unknown>;
  return parseOpenAiCompatibleResponse(data, model, route, req.toolIdMap, req.tools);
}

// ─── Ollama ───────────────────────────────────────────────────────
// Tool-capability + preference policy lives in ollama-shared.ts (the one
// canonical copy) — both routers and /api/llm/health consume it there.

export interface OllamaModelInfo {
  name: string;
  /** Disk footprint in bytes from /api/tags — proxy for inference speed.
   *  0 means the endpoint did not report a size (sorted last). */
  sizeBytes: number;
  /** Architecture families reported by /api/tags details. */
  families: string[];
}

const OLLAMA_PROBE_TTL_MS = 5 * 60_000;
/** Probe budget for /api/tags. Tags is cheap on a warm Ollama but a cold
 *  service on a loaded dev box can exceed 1.5s — a false timeout marks the
 *  WHOLE provider failed for the run (provider-scope) and, on repeat,
 *  cools it down for a minute. 4s keeps deployed-env probing bounded while
 *  tolerating local cold-start jitter. */
const OLLAMA_PROBE_TIMEOUT_MS = 4_000;
let _ollamaProbeCache: { at: number; models: OllamaModelInfo[] } | null = null;

/** Keep the model hot server-side slightly longer than our warm cache so a
 *  cached "warm" mark never outlives the actual loaded model. */
const OLLAMA_KEEP_ALIVE = "10m";
const OLLAMA_WARM_TTL_MS = 8 * 60_000;
/** Default budget for a cold model load — separate from inference time. */
const OLLAMA_LOAD_TIMEOUT_DEFAULT_MS = 120_000;
const _ollamaWarmCache = new Map<string, number>(); // `${endpoint}|${model}` → warmedAt
/** FIFO tail serializing model loads — concurrent cold loads on one Ollama
 *  host exhaust RAM and kill both requests. */
let _ollamaLoadTail: Promise<unknown> = Promise.resolve();

/** Test seam: inject a probe result instead of calling /api/tags. */
let _ollamaProbeOverride: (() => Promise<(OllamaModelInfo | string)[]>) | null = null;

/** @internal Test-only seam to override the Ollama model probe. */
export function _setOllamaProbeForTests(
  probe: (() => Promise<(OllamaModelInfo | string)[]>) | null,
): void {
  _ollamaProbeOverride = probe;
}

/** @internal Test-only seam to reset warm/load state. */
export function _resetOllamaWarmForTests(): void {
  _ollamaWarmCache.clear();
  _ollamaLoadTail = Promise.resolve();
}

function ollamaLoadTimeoutMs(): number {
  return Number(process.env.OLLAMA_LOAD_TIMEOUT_MS) || OLLAMA_LOAD_TIMEOUT_DEFAULT_MS;
}

function normalizeOllamaModelInfo(entry: OllamaModelInfo | string): OllamaModelInfo {
  return typeof entry === "string" ? { name: entry, sizeBytes: 0, families: [] } : entry;
}

async function probeOllamaModels(endpoint: string, ctx: AttemptContext): Promise<OllamaModelInfo[]> {
  if (_ollamaProbeOverride) return (await _ollamaProbeOverride()).map(normalizeOllamaModelInfo);
  if (_ollamaProbeCache && Date.now() - _ollamaProbeCache.at < OLLAMA_PROBE_TTL_MS) {
    return _ollamaProbeCache.models;
  }
  const res = await fetchWithTimeout(
    `${endpoint}/api/tags`,
    { method: "GET" },
    Math.min(ctx.timeoutMs, OLLAMA_PROBE_TIMEOUT_MS),
    "Ollama probe",
    ctx.signal,
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new ProviderAttemptError(
      "ollama",
      "auto",
      classifyHttpFailure(res.status, txt, parseRetryAfterMs(res.headers, txt)),
    );
  }
  const data = (await res.json()) as {
    models?: Array<Record<string, unknown>>;
  };
  const models: OllamaModelInfo[] = [];
  for (const m of data.models ?? []) {
    const name =
      typeof m.name === "string" ? m.name : typeof m.model === "string" ? m.model : null;
    if (!name) continue;
    const details = (m.details ?? {}) as Record<string, unknown>;
    const families: string[] = [];
    if (typeof details.family === "string") families.push(details.family);
    if (Array.isArray(details.families)) {
      for (const f of details.families) if (typeof f === "string") families.push(f);
    }
    models.push({ name, sizeBytes: typeof m.size === "number" ? m.size : 0, families });
  }
  _ollamaProbeCache = { at: Date.now(), models };
  return models;
}

/** Models whose size the endpoint did not report sort after known sizes —
 *  an unknown footprint is not evidence of a fast model. */
function ollamaSizeRank(m: OllamaModelInfo): number {
  return m.sizeBytes > 0 ? m.sizeBytes : Number.MAX_SAFE_INTEGER;
}

/** Context-window tag convention (`name:8k`) used by LiTT's local builds.
 *  Between equal-size candidates the smaller window wins — a 64k KV/attention
 *  budget on modest local hardware turns a 120s inference into a timeout.
 *  Untagged models sort last (unknown, not proven-small). */
function ollamaCtxRank(m: OllamaModelInfo): number {
  const tag = m.name.match(/:(\d+)k$/i);
  return tag ? Number(tag[1]) : Number.MAX_SAFE_INTEGER;
}

/** Reasoning-model families Ollama can suppress via `think:false` — a
 *  thinking model emits a long `reasoning` preamble before `content`/tool
 *  calls, which burns the whole attempt budget before a single tool call
 *  arrives. */
const OLLAMA_REASONING_FAMILY = /qwen3|deepseek-r1|deepseek-v3\.1|gpt-oss|magistral/i;

/** LiTT builds that are actually thinking models — litt-hermes-fast is the
 *  qwen3 build whose template carries the think gate (and whose weights emit
 *  reasoning regardless of /no_think). litt-hermes, litt-builder, litt-tools,
 *  litt-coder and litt-fast are NON-thinking builds — sending think:false to
 *  them risks an API error on servers that validate unknown fields, and buys
 *  nothing. */
const OLLAMA_LITT_THINKING_BUILD = /^litt-hermes-fast/i;

function isOllamaReasoningModel(m: OllamaModelInfo | undefined, name: string): boolean {
  if (OLLAMA_LITT_THINKING_BUILD.test(name)) return true;
  if (OLLAMA_REASONING_FAMILY.test(name)) return true;
  return !!m?.families.some((f) => OLLAMA_REASONING_FAMILY.test(f));
}

/** Pick a local model. When the request requires tools, only tool-capable
 *  families are eligible — a model that cannot emit tool calls is never
 *  selected just because it is free. Among eligible candidates the smallest
 *  footprint wins: local CPU inference latency scales with size, and a
 *  smaller model also loads faster and leaves RAM headroom. */
function pickOllamaModel(
  available: OllamaModelInfo[],
  toolsRequired: boolean,
  minCtxTokens = 0,
): string | null {
  const override = process.env.OLLAMA_MODEL;
  if (override) return override;
  if (available.length === 0) return null;
  // Tool lane: defer to the shared validated preference order
  // (ollama-shared.preferredLocalToolModel) — a size-first pick would
  // choose a smaller unvalidated build over the proven builder model.
  // Candidates are size/ctx-sorted first so the shared fallback picks the
  // smallest capable model when no validated litt-* build matches.
  const sorted = [...available].sort(
    (a, b) => ollamaSizeRank(a) - ollamaSizeRank(b) || ollamaCtxRank(a) - ollamaCtxRank(b),
  );
  if (toolsRequired) {
    const preferred = preferredLocalToolModel(
      sorted.map((m) => m.name),
      minCtxTokens,
    );
    if (preferred) return preferred;
    return null;
  }
  return sorted[0].name;
}

/** Models Ollama currently holds in memory (GET /api/ps). Returns null when
 *  the endpoint can't be asked — callers then warm unconditionally. */
async function listLoadedOllamaModels(
  endpoint: string,
  ctx: AttemptContext,
): Promise<Set<string> | null> {
  try {
    const res = await fetchWithTimeout(
      `${endpoint}/api/ps`,
      { method: "GET" },
      Math.min(ctx.timeoutMs, OLLAMA_PROBE_TIMEOUT_MS),
      "Ollama ps",
      ctx.signal,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    return new Set(
      (data.models ?? [])
        .map((m) => m.name ?? m.model)
        .filter((n): n is string => !!n),
    );
  } catch (err) {
    if (err instanceof UpstreamAbortError) throw err;
    return null;
  }
}

/** Serialize model loads. A queued warmer that loses its own budget race
 *  still lets the load finish server-side — the next caller finds a hot
 *  model instead of a second concurrent load fighting for RAM. */
function withOllamaLoadLock<T>(waitMs: number, fn: () => Promise<T>): Promise<T> {
  const run = _ollamaLoadTail.then(fn);
  _ollamaLoadTail = run.then(
    () => undefined,
    () => undefined,
  );
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new ProviderTimeoutError("Ollama load queue", waitMs)), waitMs);
  });
  timeout.catch(() => {});
  return Promise.race([run, timeout]).finally(() => clearTimeout(timeoutId));
}

/**
 * Ensure `model` is resident before the inference attempt. Cold model
 * loading is a separate budget from inference (`OLLAMA_LOAD_TIMEOUT_MS`,
 * clipped by the agent deadline): folding a multi-GB load into the
 * inference timeout meant every cold request timed out mid-load.
 *
 * Loads are serialized across this process; a model already resident
 * (`/api/ps`) or recently warmed costs nothing.
 */
async function ensureOllamaModelWarm(
  endpoint: string,
  model: string,
  ctx: AttemptContext,
): Promise<void> {
  const cacheKey = `${endpoint}|${model}`;
  const warmedAt = _ollamaWarmCache.get(cacheKey);
  if (warmedAt && Date.now() - warmedAt < OLLAMA_WARM_TTL_MS) return;

  const loadBudgetMs = computeAttemptTimeout(ctx.deadlineMs, ollamaLoadTimeoutMs());
  if (loadBudgetMs === null) {
    throw new AgentBudgetExhaustedError(
      ctx.deadlineMs ? Math.max(0, ctx.deadlineMs - Date.now()) : 0,
      `ollama/${model} warm load cannot fit in remaining budget`,
    );
  }

  try {
    await withOllamaLoadLock(loadBudgetMs, async () => {
      const warmedInside = _ollamaWarmCache.get(cacheKey);
      if (warmedInside && Date.now() - warmedInside < OLLAMA_WARM_TTL_MS) return;
      const loaded = await listLoadedOllamaModels(endpoint, ctx);
      if (loaded?.has(model)) {
        _ollamaWarmCache.set(cacheKey, Date.now());
        return;
      }
      const res = await fetchWithTimeout(
        `${endpoint}/api/generate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // Empty prompt + stream:false → Ollama loads the model and
          // returns once it is resident; keep_alive holds it in RAM.
          body: JSON.stringify({ model, prompt: "", keep_alive: OLLAMA_KEEP_ALIVE, stream: false }),
        },
        loadBudgetMs,
        "Ollama warm",
        ctx.signal,
        ollamaDispatcher(),
      );
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new ProviderAttemptError(
          "ollama",
          model,
          classifyHttpFailure(res.status, txt, parseRetryAfterMs(res.headers, txt)),
        );
      }
      await res.text().catch(() => "");
      _ollamaWarmCache.set(cacheKey, Date.now());
    });
  } catch (err) {
    if (
      err instanceof ProviderAttemptError ||
      err instanceof UpstreamAbortError ||
      err instanceof AgentBudgetExhaustedError
    ) {
      throw err;
    }
    throw new ProviderAttemptError("ollama", model, classifyThrownFailure(err));
  }
}

async function attemptOllama(
  _model: string,
  req: AttemptRequest,
  ctx: AttemptContext,
): Promise<LLMToolCallResponse> {
  const endpoint = resolveBasicOllamaEndpoint();

  let available: OllamaModelInfo[];
  const override = process.env.OLLAMA_MODEL;
  try {
    available = await probeOllamaModels(endpoint, ctx);
  } catch (err) {
    if (err instanceof UpstreamAbortError) throw err;
    // A busy Ollama — mid model-load, serialized to one model — can stall
    // /api/tags past the 1500ms probe budget. That is liveness ambiguity,
    // not proof the route is dead; treating it as fatal makes the ONLY
    // working route disappear the moment Ollama is loading (confirmed live:
    // 16k probe timed out while a 2.5GB model unloaded → cloud-only →
    // all-routes-failed). With an explicit OLLAMA_MODEL the tag list is
    // only needed for auto-selection, so fall through to a synthetic
    // candidate and let the warm-load/inference calls decide liveness.
    // Without an override the probe failure stands.
    if (override) {
      available = [normalizeOllamaModelInfo(override)];
    } else if (err instanceof ProviderAttemptError) {
      throw err;
    } else {
      throw new ProviderAttemptError("ollama", "auto", classifyThrownFailure(err));
    }
  }

  // An explicit route-level model (OLLAMA_MODEL env entry, or a picker hint
  // the planner unshifted to models[0]) always wins over auto-pick. "auto"
  // is the sentinel for no-preference. A hinted model that is not installed
  // surfaces as an honest attempt failure downstream, never a silent swap.
  const hinted = _model && _model !== "auto" ? _model : null;
  // Estimate the request's footprint once — it both context-filters the
  // auto-pick (a model whose window cannot hold the prompt is a
  // guaranteed HTTP 400, not a slow turn) and bounds the output below.
  const promptEst = estimateOllamaPromptTokens(
    req.systemPrompt,
    req.messages,
    toOpenRouterTools(req.tools),
  );
  const model = hinted ?? pickOllamaModel(available, req.tools.length > 0, promptEst);
  if (!model) {
    throw new ProviderAttemptError("ollama", "auto", {
      class: "model_unavailable",
      scope: "provider",
      message: req.tools.length > 0
        ? "No tool-capable local model loaded in Ollama"
        : "No local models loaded in Ollama",
    });
  }

  // Cold-start is bounded separately (OLLAMA_LOAD_TIMEOUT_MS); the agent
  // deadline bounds both phases together.
  await ensureOllamaModelWarm(endpoint, model, ctx);

  // Re-clip inference to the budget actually left after any load.
  const inferenceTimeoutMs = computeAttemptTimeout(ctx.deadlineMs, ctx.timeoutMs);
  if (inferenceTimeoutMs === null) {
    throw new AgentBudgetExhaustedError(
      ctx.deadlineMs ? Math.max(0, ctx.deadlineMs - Date.now()) : 0,
      `ollama/${model} inference cannot fit in remaining budget`,
    );
  }
  const inferenceCtx: AttemptContext = { ...ctx, timeoutMs: inferenceTimeoutMs };

  const route: PlannedProvider = {
    provider: "ollama",
    adapter: "ollama",
    costClass: "LOCAL",
    capabilities: { tools: true, vision: false, structuredOutput: false, coding: true },
    models: [model],
    timeoutMs: inferenceTimeoutMs,
    health: "healthy",
    credentialState: "not_required",
  };
  // Small-context output budget: num_ctx is shared by prompt + tools +
  // transcript + response. When the tag advertises the window (":Nk"),
  // clamp max_tokens to what actually fits so Ollama cannot silently
  // truncate the prompt to honor an oversized num_predict. The caller's
  // explicit budget wins when it is already smaller.
  let effReq = req;
  const ctxTokens = ollamaContextTokens(model);
  if (ctxTokens) {
    const headroom = ctxTokens - promptEst - 256;
    const declared = req.maxTokens ?? 4096;
    // Always bound the generation: an absent max_tokens means Ollama
    // decodes to ctx exhaustion, and on CPU-bound local hardware an
    // unbounded write turn (measured >15min at ~5-8 tok/s) blows through
    // every attempt budget. Cap at min(headroom, declared) so the
    // response can neither overflow the window nor run unbounded.
    const bound = Math.max(Math.min(headroom, declared), 256);
    if (bound !== req.maxTokens) {
      effReq = { ...req, maxTokens: bound };
      logRoute("ollama_ctx_budget", {
        model,
        ctxTokens,
        promptEst,
        maxTokens: effReq.maxTokens,
      });
    }
  }

  const modelInfo = available.find((m) => m.name === model);
  return attemptOpenAiCompatible(route, model, effReq, inferenceCtx, {
    baseUrl: `${endpoint}/v1`,
    headers: {},
    // Reasoning-family builds (qwen3/deepseek/gpt-oss) emit a long
    // `reasoning` preamble before content/tool calls — that preamble alone
    // exhausted the attempt timeout on local hardware. think:false asks the
    // model to answer directly; Ollama ignores it for non-thinking models
    // only when the family advertises thinking, so gate on the metadata.
    // keep_alive holds the model resident across build turns — without it a
    // multi-GB reload can land mid-run (inference alone does not refresh the
    // unload timer on every Ollama version).
    extraBody: {
      keep_alive: OLLAMA_KEEP_ALIVE,
      ...(isOllamaReasoningModel(modelInfo, model) ? { think: false } : {}),
    },
    dispatcher: ollamaDispatcher(),
  });
}

// ─── All-routes failure ───────────────────────────────────────────

export interface RouteAttemptFailure {
  provider: string;
  model: string;
  class: FailureClass;
  httpStatus?: number;
  latencyMs: number;
  message: string;
}

/**
 * P0 R4 (execution integrity, audit D6): the persisted form of a
 * failed route attempt. Deliberately STRUCTURAL — provider, model,
 * failure class, HTTP status. The raw upstream `message` is excluded:
 * it is provider-controlled text that can echo request data, and the
 * failure class IS the transition reason the contract requires.
 */
export interface SanitizedRouteAttempt {
  provider: string;
  model: string;
  class: FailureClass;
  httpStatus?: number;
}

export function sanitizeRouteAttempts(
  attempts: readonly RouteAttemptFailure[],
): SanitizedRouteAttempt[] {
  return attempts.map((a) => ({
    provider: a.provider,
    model: a.model,
    class: a.class,
    ...(a.httpStatus !== undefined ? { httpStatus: a.httpStatus } : {}),
  }));
}

/**
 * P0 R4: one model-transition record on a run — why the serving model
 * changed, or was reached only after failures. Persisted on the run
 * result (and as a model_transition action event) so a later reader
 * can reconstruct previous model → current model → reason without
 * server logs. `reason` is the failed attempts' failure classes
 * joined, "route_fallback" when the router served a different model
 * without a recorded attempt failure, or "no_file_write_calls" for a
 * build-capability-guard switch.
 */
export interface ModelTransitionRecord {
  /** The model the caller asked the router to serve for the step. */
  from: string;
  /** The model that actually served (or the guard's next build model). */
  to: string;
  /** Serving provider (the next build model's provider for guard switches). */
  provider: string;
  reason: string;
  failover?: SanitizedRouteAttempt[];
  step?: number;
}

/**
 * Every eligible provider route failed (or none were eligible). Carries the
 * structured per-attempt failure list for diagnostics and a truthful,
 * secret-free message for the user.
 */
export class AllRoutesFailedError extends Error {
  readonly userMessage: string;

  constructor(
    public readonly failures: RouteAttemptFailure[],
    public readonly excluded: Array<{ provider: string; reason: string }>,
  ) {
    super(buildAllFailedMessage(failures, excluded));
    this.name = "AllRoutesFailedError";
    const laneNames: Record<string,string> = { gemini:"Gemini free", groq:"Groq free", openrouter:"OpenRouter free", mistral:"Mistral free", cloudflare:"Cloudflare free", ollama:"Ollama local", openai:"OpenAI" };
    // Name EVERY lane with its failure class/status — discarding all
    // but the last error hid which free lane actually died (2026-12-15).
    const named = failures.map((f) =>
      `${laneNames[f.provider] ?? f.provider}: ${f.class}${f.httpStatus ? ` ${f.httpStatus}` : ""}`);
    this.userMessage = `LiTT couldn't finish that reply — ${named.length ? named.join("; ") : "its free model lanes were unavailable"}. Your project and completed work are preserved — try again shortly.`;
  }
}

/**
 * Route-plan summary reported via `onRoutePlan` — the honest plan record
 * for one call: the ordered routes the planner produced (with candidate
 * models) plus every exclusion with its reason, including per-model
 * deterministic exclusions the attempt loop would otherwise only log
 * (token-ceiling / context-window / cooldown skips). Provider/model
 * names and reason codes only — never secrets.
 */
export interface RoutePlanSummary {
  routes: Array<{
    provider: string;
    models: string[];
    costClass: PlannedProvider["costClass"];
  }>;
  excluded: Array<{ provider: string; reason: string }>;
  estimatedRequestTokens: number;
}

function buildAllFailedMessage(
  failures: RouteAttemptFailure[],
  excluded: Array<{ provider: string; reason: string }>,
): string {
  // Named per-lane summary (provider/model/class/status only — raw
  // upstream messages stay in server logs, never chat).
  const named = failures.map((f) =>
    `${f.provider}/${f.model}: ${f.class}${f.httpStatus ? ` ${f.httpStatus}` : ""}`);
  const excl = excluded.map((e) => `${e.provider} excluded (${e.reason})`);
  return `All model routes failed. ${[...named, ...excl].join("; ") || "No eligible routes."}`;
}

// ─── In-text tool-call markup hygiene ─────────────────────────────
//
// Markup shapes and stripping live in ./tool-call-markup — the one
// shared boundary used here (adapter boundary) and by the text-only V1
// route path.

/**
 * Strip in-text tool-call markup from a provider response. Returns the
 * response unchanged when the text contains no recognizable markup, so
 * the common path is a no-op.
 */
function stripInTextToolCallMarkup(resp: LLMToolCallResponse): LLMToolCallResponse {
  const text = resp.text;
  if (!text) return resp;
  const stripped = stripToolCallMarkupText(text);
  if (stripped === text.trim()) return resp;
  return { ...resp, text: stripped };
}

// ─── Call LLM with tools ──────────────────────────────────────────

/**
 * Route a tool-calling request through the Basic provider plan.
 *
 * Providers are selected by the registry (cost policy → capabilities →
 * credentials → health). Each provider attempt shares the caller's absolute
 * deadline: attemptTimeout = min(routeTimeout, remainingBudget - margin).
 * A provider-scope failure (401/402/provider-403/408/timeout/429/5xx/network)
 * stops the whole provider for this call; a model-scope failure (400/404/
 * model-403) advances to the next candidate model inside the same provider.
 *
 * Failover is transparent to the agent: the normalized LLMMessage transcript
 * carries every completed tool call and result, so the replacement provider
 * continues exactly where the failed one stopped — no tool is re-executed.
 */
/**
 * Deterministic site.compose plan from the user's own words (Larry,
 * 2026-12-13). Used twice: precomputed instantly on BUILD step one so
 * the approval card pops with no model wait, and as the fallback when
 * every model route fails. Pack repair fills completeness, approval
 * still gates the write, photos stay real-only. Returns null when the
 * ask is not a site build or a compose already ran this turn.
 */
const NEGATED_BUILD_MENTION =
  /\b(?:don'?t|do\s+not|doesn'?t|does\s+not|never|no|not|can'?t|cannot|won'?t|isn'?t|aren'?t)\b[^.!?;,]*/gi;

/**
 * True only when the user's own words contain a non-negated build ask.
 * Clause-local negation is removed first: "We don't have a website yet"
 * is a state, not a request; "Don't build me a website" is a refusal;
 * "We don't have a website yet. Can you build one?" has a positive
 * second clause and still composes.
 */
function hasPositiveBuildAsk(text: string): boolean {
  const positive = text.replace(NEGATED_BUILD_MENTION, " ");
  return /\b(build|rebuild|make|create|fix|improve|redesign|website|site|page|homepage)\b/i.test(
    positive,
  );
}

export function deterministicComposeResponse(
  messages: LLMMessage[],
  tools: ToolDefinition[],
): LLMToolCallResponse | null {
  const composeTool = tools.find((t) => t.id === "site.compose");
  // Round 16: the deterministic shortcut fires only on the
  // owner's own words — a loop-injected internal nudge
  // (origin:"internal") never supplies the build intent, and
  // never shadows the owner's brief either.
  const lastUser =
    [...messages]
      .reverse()
      .find((m) => m.role === "user" && m.origin === undefined)?.content ?? "";
  const alreadyComposed = messages.some((m) => m.role === "tool" && /site\.compose|Compose Site/i.test(m.content ?? ""));
  // The deterministic shortcut may fire only on the user's OWN words.
  // The turn resolver annotates referential follow-ups with prior-turn
  // text — a leading "[Context: …]" block or a trailing " — referring
  // to: …" / " — in the context of: …" suffix (turn-resolver.ts).
  // Those annotations are conversation context for the model, never
  // the user's request: judging them here let a spoken story request
  // whose resolver annotation quoted the project's original brief
  // synthesize a compose plan the user never asked for (production
  // run 1da4c37c, 2026-12-21). Strip the annotations for the gate
  // tests; plan extraction below still reads the full text, so a
  // genuine brief carrying an annotation keeps its content.
  const ownWords = lastUser
    .replace(/^\[Context:[^\]]*\]\s*/, "")
    .replace(/\s+—\s+(?:referring to|in the context of):[\s\S]*$/i, "");
  // Detailed rebuild/redesign briefs are builds (Larry 2026-12-13):
  // they must edit via compose, never route to deploy/generic template.
  const isBuild = hasPositiveBuildAsk(ownWords);
  if (!composeTool || alreadyComposed || !isBuild) return null;
  // This plan is a BUSINESS template (services/gallery/process/
  // features/areas/faq/booking/contact). Precomputing it for every
  // build ask forced that template onto non-business requests
  // (2026-12-29 qualification: an astronomy/portfolio brief got
  // Services + Book a visit under the title "Your Website", and the
  // model never saw the request). Only a brief carrying a business
  // signal gets the instant template; anything else goes to the
  // model, and the all-routes-failed fallback fails honestly
  // instead of shipping the wrong site.
  // Negated mentions are not signals: "not a business: no services,
  // no booking" must not trip the gate it is refusing.
  const signalWords = ownWords.replace(
    /\b(?:no|not|never|without|don'?t|do not|doesn'?t|does not)\b[^.!?;,]*/gi,
    " ",
  );
  const businessSignal =
    /\b(business|shop|store|salon|groom\w*|restaurant|cafe|coffee|bakery|plumb\w*|roof\w*|clean\w*|repair|clinic|dentist|barber|landscap\w*|contractor|services?|booking|appointments?|customers?|clients?|menu|pricing|prices|quote|storefront|company|firm|agency|gym|fitness|hotel|motel|daycare|vet|auto|mechanic|electric\w*|hvac|lawn|moving company)\b/i.test(
      signalWords,
    );
  if (!businessSignal) return null;
  // Content signals (dog/topic/design) still read the full text: once
  // the user's own words establish a build, a resolver annotation
  // legitimately names what the build is about ("build it — referring
  // to: <the dog-grooming brief>").
  const dog = /dog|groom/i.test(lastUser);
  // The brief's own design words govern the plan's theme/accent
  // (2026-12-18 defect: "dark design with green accents" planned as
  // ocean/210 because the topic regex below was the only design input
  // and the accent hue was a hardcoded constant). No design words in
  // the brief → the historical defaults below apply unchanged.
  const briefDesign = designFromBrief(lastUser);
  const quoted = lastUser.match(/["“]([^"”]{3,60})["”]/)?.[1]?.trim();
  const forMatch = lastUser.match(/\bfor\s+(?:a\s+|an\s+|the\s+)?([A-Z][A-Za-z0-9&' ]{2,50}?)(?:\s+in\s+|\s+with\b|[.,]|$)/)?.[1]?.trim();
  const town = /spring lake/i.test(lastUser) ? "Spring Lake" : null;
  // The brief's own name wins; the Spring Lake dog title is only for
  // a brief that actually says Spring Lake (2026-12-29: an Austin
  // brief naming "Paws Up Austin" was titled Spring Lake Dog
  // Grooming because the dog branch ran before the name extraction).
  const title =
    quoted ||
    forMatch ||
    (dog && town ? "Spring Lake Dog Grooming" : dog ? "Dog Grooming" : "Your Website");
  // Dog services come from the pets pack itself (2026-12-18): the
  // pack's demo services are the template content, pack-sourced with
  // plain prices. The hardcoded list this replaces restated the pack
  // with "Sample price" baked into every text — one of the two
  // sources of the live rerun's every-price-stamped-a-sample defect
  // (repair's pack copies were the other). demoServices is optional
  // on the pack type, so guard it the same way the hours block below
  // guards demoHours: if the pack ever ships without demo services,
  // fall back to the generic price-free list — no fabricated prices,
  // no sample stamps (CI caught the unguarded access, TS18048).
  const packDogServices = dog ? PETS_ANIMALS_PACK.demoServices : undefined;
  // Run 13 (2026-12-21): when the brief itself enumerates the services
  // ("We offer baths, haircuts, …"), that list is authoritative for the
  // plan — the same rule this composer already applies to the brief's
  // design words, sections and form fields below. The pack list this
  // replaces folded brief items into bundles: "haircuts" existed only
  // inside "Full groom" ("Bath plus breed-standard haircut, …"), so
  // the composed page was never 1-to-1 with the brief, and the
  // brief-services judge stayed silent because its synonym rule
  // (a groom-named service covers "haircuts" — the runs 7/8 ruling,
  // pinned in brief-services.test.ts) deemed the item covered. Each
  // brief item now becomes its own card under the brief's own words:
  // the pack demo's description/price when a demo carries the same
  // name, else the plain definitional description
  // (genericServiceDescription — what the service IS, never an
  // invented fact about the business). A brief naming no services
  // keeps the pack/generic lists unchanged.
  const briefServices = dog ? extractBriefServices(lastUser) : null;
  const briefServiceItems: Array<Record<string, unknown>> | null = briefServices
    ? briefServices.map((item) => {
        const itemKey = [...item.tokens].sort().join(" ");
        const demo = packDogServices?.find(
          (d) => [...serviceTokens(d.title)].sort().join(" ") === itemKey,
        );
        if (demo) return { ...packDemoServiceItem(demo), title: item.name };
        return {
          title: item.name,
          text: genericServiceDescription(item.name) ?? `${item.name} for your dog.`,
        };
      })
    : null;
  const services: Array<Record<string, unknown>> = briefServiceItems ?? (packDogServices?.length ? packDogServices.map(packDemoServiceItem) : [
    { title: "Core service", text: "The main service, done carefully and checked before we call it finished." },
    { title: "Repairs & fixes", text: "Honest diagnosis first, then the fix we agreed together." },
    { title: "Maintenance", text: "Regular upkeep that prevents bigger problems later." },
    { title: "Consultation", text: "Straight answers and a clear plan before any work starts." },
    { title: "Custom work", text: "Tell us what you need — we confirm scope and timing first." },
    { title: "Follow-up care", text: "We check the finished work and stand behind it." },
  ]);
  // Sections the brief itself names (2026-12-18, second live plan
  // failure): this list used to be fixed, so an asked-for "about
  // section" and "photo gallery" missed the plan — the gallery wore
  // the pack's testimonial-flavoured heading "Happy guests" and no
  // about section existed at all — while an unrequested Reviews
  // section rode along. Now: requested sections are added or made
  // visible as what they are (About early, gallery headed "Gallery"),
  // and the composer's own testimonials section is planned only when
  // the brief asks for reviews. A brief naming no sections keeps the
  // historical list otherwise untouched. (Pack-required sections,
  // testimonials included, still arrive via repairSitePlan for pack
  // builds — the pack contract is enforced there and at validation,
  // including execution-time validation against the project's stored
  // pack, so it is not this composer's call to remove them.)
  const briefSections = sectionsFromBrief(lastUser);
  const refusedKinds = refusedSectionsFromBrief(lastUser);
  const bookingRefused = refusedKinds.has("booking") || refusedKinds.has("form");
  // Fields the brief itself named for the form (2026-12-18): they are
  // authoritative — planned first, under the brief's own labels —
  // with the standard fields the brief did not name after them. A
  // brief naming no fields keeps the historical list untouched.
  // (repairSitePlan's form merge enforces the same rule for model
  // plans; fieldKey mirrors its canonical field identity.)
  const briefFormFields = formFieldsFromBrief(lastUser);
  const standardFields: Array<Record<string, unknown>> = [
    { name: "name", label: "Name", type: "text", required: true },
    { name: "phone", label: "Phone", type: "tel", required: true },
    { name: "email", label: "Email", type: "email" },
    { name: dog ? "pet_name" : "details", label: dog ? "Pet name" : "Details", type: "text" },
    ...(dog ? [{ name: "breed", label: "Breed", type: "text" }] : []),
    { name: "service", label: "Service", type: "text" },
    { name: "date", label: "Preferred date", type: "date" },
    { name: "notes", label: "Notes", type: "textarea" },
  ];
  const fieldKey = (name: unknown, label: unknown): string => {
    const raw = `${String(name ?? "")} ${String(label ?? "")}`.toLowerCase();
    if (/breed/.test(raw)) return "breed";
    if (/e ?mail/.test(raw)) return "email";
    if (/phone|tel/.test(raw)) return "phone";
    if (/pet/.test(raw)) return "pet";
    if (/date/.test(raw)) return "date";
    if (/service/.test(raw)) return "service";
    if (/note|message|detail/.test(raw)) return "notes";
    if (/name/.test(raw)) return "name";
    return raw.replace(/[^a-z]+/g, " ").trim().replace(/\s+/g, "_");
  };
  const bookingFields: Array<Record<string, unknown>> = briefFormFields
    ? [
        ...briefFormFields.map((f) => ({
          name: f.name, label: f.label, type: f.type,
          ...(f.required ? { required: true } : {}),
        })),
        ...standardFields.filter(
          (f) => !briefFormFields.some((bf) => fieldKey(bf.name, bf.label) === fieldKey(f.name, f.label)),
        ),
      ]
    : standardFields;
  const planSections: Array<Record<string, unknown>> = [
    { kind: "services", heading: briefSections.menu && !briefSections.services ? "Menu" : "Services", items: services },
    { kind: "gallery", heading: dog && !briefSections.gallery ? "Happy guests" : "Gallery", images: dog
      ? ["dog grooming bath", "happy groomed dog", "dog haircut salon", "puppy grooming", "dog nail trim grooming", "dog brush grooming salon"]
      : ["small business team", "workshop tools", "finished project", "customer service", "local business interior", "craftsman working"] },
    { kind: "process", heading: "How it works", items: [
      { title: "Tell us what you need", text: bookingRefused ? "Share the details in the contact section below." : "Share the details in the booking form below." },
      { title: "We confirm the plan", text: "We reply with timing and next steps to confirm." },
      { title: dog ? "Groom day" : "We get it done", text: dog ? "Gentle handling, quality products, checked before pickup." : "Quality work, checked before we call it finished." },
    ] },
    { kind: "features", heading: "Why choose us", items: [
      { title: "Local and accountable", text: town ? `Based in ${town} — you talk to the people doing the work.` : "You talk to the people doing the work." },
      { title: "Clear communication", text: "Straight answers before, during, and after." },
      { title: "Quality checked", text: "Finished work is checked before it is called done." },
      bookingRefused
        ? { title: "Clear next steps", text: "Get in touch and we will confirm timing and next steps." }
        : { title: "Easy booking", text: "Request a time online in under a minute." },
    ] },
    // Service area names ONLY the town the brief named (Run 13
    // follow-up, 2026-12-22): the old list hardcoded three
    // neighbouring towns onto every brief — a Spring Lake brief
    // shipped "Grand Haven, Ferrysburg, Fruitport" the owner never
    // claimed to serve. Towns the brief did not name are not the
    // composer's to add.
    { kind: "areas", heading: "Service area", towns: town ? [town] : ["Local area"] },
    { kind: "faq", heading: "Frequently asked questions", items: [
      { question: "How do I get started?", answer: bookingRefused ? "Get in touch and we will confirm the next step." : "Use the booking form and we will confirm the next step." },
      { question: "What does it cost?", answer: dog ? "Pricing depends on your dog's size and coat — ask for a quote; no price is promised here." : "Pricing depends on the job — ask for a quote; no price is promised here." },
      { question: "How soon can you help?", answer: "Timing depends on availability; we confirm it with you directly." },
      { question: "What areas do you serve?", answer: "See the service area section; ask if your town is not listed." },
      { question: "What should I prepare?", answer: dog ? "Bring your dog on a leash and tell us about any sensitivities." : "Share photos and details in your request so we can plan properly." },
    ] },
    // No testimonials section, even when the brief asks for
    // reviews (Run 13 follow-up, 2026-12-22): the composer has no
    // real customer words to put in it, and the old sample item
    // ("Sample review — friendly, careful…") shipped as page
    // content. An absent section is honest; repair and pack
    // validation both accept the absence now. If the user provided
    // actual review text, a model plan can carry it and repair
    // keeps the items that trace to the brief.
    { kind: "booking", heading: "Book a visit", formKind: "reservation", button: "Request this time", fields: bookingFields },
    { kind: "contact", heading: "Contact", items: [
      { label: "Hours", value: bookingRefused ? "Contact for current hours" : "By appointment" },
      { label: "Location", value: town ? `${town}, Michigan` : "Local service area" },
    ] },
    { kind: "footer", text: `${title}${town ? ` — ${town}, Michigan` : ""}` },
  ];
  if (briefSections.about) {
    planSections.splice(1, 0, { kind: "about", heading: "About", text: dog
      ? `Welcome to ${title}. Gentle grooming and spa care for ${town ? `${town} dogs` : "dogs"} — every visit starts with a calm hello and a coat check, then a warm bath, careful drying, and a finish matched to your dog's coat and comfort.`
      : `Welcome to ${title} — quality service, clear communication, and easy booking. Tell us what you need and we will confirm the plan, timing, and price before any work starts.` });
  }
  if (briefSections.menu && briefSections.services) {
    planSections.splice(1, 0, { kind: "menu", heading: "Menu", items: services });
  }
  if (briefSections.pricing && !briefSections.services) {
    planSections.splice(2, 0, { kind: "pricing", heading: "Pricing", plans: [
      { name: "Sample package", price: "Ask for pricing", features: ["Sample pricing — final quote confirmed before work starts"] },
    ] });
  }
  if (briefSections.hours) {
    // Hours are facts, so the plan promises none it was not given —
    // The pack's demoHours no longer stand in (Run 13 follow-up,
    // 2026-12-22): they are template day/time rows the brief never
    // gave — the fabrication guard flags them as invented and the
    // placeholder settlement rewrites them to "[Your opening
    // hours]" on the stored page. The honest hours block is the
    // by-appointment line, with no days or times claimed.
    const contactIdx = planSections.findIndex((s) => s.kind === "contact");
    planSections.splice(contactIdx >= 0 ? contactIdx : planSections.length, 0, {
      kind: "hours", heading: "Hours",
      items: [{ day: "Visit", hours: "By appointment — book online for current hours" }],
      text: "By appointment — book online for current availability.",
    });
  }
  // Sections the brief explicitly refused never enter the plan,
  // even though the template carries them by default — and the
  // refusal is stamped into the inputs so pack repair, execution
  // validation and HTML assembly enforce the same constraint
  // instead of topping the refused sections back up (2026-12-29,
  // Paws Up Austin: repair re-added "Happy guests" + "Book a
  // visit" after this filter had removed gallery + booking).
  const finalSections = planSections.filter(
    (sec) => !sectionMatchesRefused(sec, refusedKinds),
  );
  const userConstraints = userConstraintsFromBrief(lastUser);
  return {
    text: "Here is the plan — tap Continue and I will build it.",
    toolCalls: [{
      toolCallId: `deterministic-compose-${Date.now()}`,
      toolId: "site.compose",
      inputs: {
        title,
        allowOverwrite: true,
        seoTitle: dog && town ? `${title} - Pet Services in Spring Lake, Michigan` : undefined,
        description: bookingRefused
          ? `${title} — quality service, clear communication, and care you can count on.`
          : dog && town ? "Gentle grooming and spa care for Spring Lake dogs." : `${title} — quality service, clear communication, easy booking.`,
        theme: briefDesign.theme ?? (/blue|ocean|dog|groom/i.test(lastUser) ? "ocean" : "light"),
        accentHue: briefDesign.accentHue ?? 210,
        hero: {
          variant: "split",
          // Exact copy the brief demanded wins over every template
          // heading (pilot 2026-12-30: "hero headline must be
          // exactly: Fresh pilot bread …" shipped the generic
          // template instead).
          heading: extractExactHeroHeadline(lastUser) ??
            (dog && town ? "Gentle Grooming & Spa for Spring Lake Dogs" : title),
          subheading: bookingRefused
            ? (dog ? "Baths, full grooms, puppy first visits, and nail care." : "Quality service and clear prices.")
            : dog ? "Baths, full grooms, puppy first visits, and nail care — book a visit today." : "Quality service, clear prices, easy booking.",
          cta: bookingRefused ? "Contact us" : "Book a visit",
          href: bookingRefused ? "#contact" : "#booking",
          image: dog ? "dog grooming salon happy dog" : "small business team working",
        },
        sections: finalSections,
        ...(refusedKinds.size > 0 ? { refusedSections: [...refusedKinds] } : {}),
        ...(requestedGalleryPhotoCount(lastUser)
          ? { galleryMinPhotos: requestedGalleryPhotoCount(lastUser) }
          : {}),
        ...(userConstraints.length > 0 ? { userConstraints } : {}),
      },
    }],
    finishReason: "tool_calls",
    model: "deterministic-compose",
    provider: "deterministic",
  };
}

export async function callLLMWithTools(
  systemPrompt: string,
  messages: LLMMessage[],
  tools: ToolDefinition[],
  options?: {
    model?: string;
    temperature?: number;
    maxTokens?: number;
    /** File-generation steps may use a larger output budget on qualified routes. */
    fileGenerationBudget?: boolean;
    toolChoice?: "auto" | "required" | "none";
    evalMetadata?: LLMCallMetadata;
    /** Absolute timestamp after which this call must not run (agent runtime budget). */
    deadlineMs?: number;
    /** Optional upstream/client abort signal to propagate to all provider calls. */
    signal?: AbortSignal;
    /** BYOK: user-supplied API key — opts this request into USER_FUNDED routes. */
    userApiKey?: string;
    /** BYOK: which provider the key belongs to (openai-compatible only for tools). */
    byokProvider?: "openai" | "openai-compatible";
    /** BYOK: model override on the user's account. */
    byokModel?: string;
    /** BYOK: base URL for an openai-compatible user endpoint. */
    byokBaseUrl?: string;
    /**
     * Require a vision-capable route (only vision providers are attempted)
     * and honor LLMMessage.images as image input.
     */
    requireVision?: boolean;
    /**
     * BUILD runs only: the initial model selection must start on a proven
     * file writer (registry reliableFileWriting). The 3-step demotion
     * guard (buildCapabilityGuard) stays as the mid-run safety net.
     */
    requireReliableFileWriting?: boolean;
    /** BUILD step one: cap the local attempt at 30s (approval latency). */
    fastFirstStep?: boolean;
    /**
     * P1: Server-derived entitlement for managed paid providers.
     * NEVER from client input. When true, LITT_PAID routes (managed
     * OpenAI) are eligible as last-resort fallback.
     */
    allowLittPaidProviders?: boolean;
    /**
     * INTERNAL: set by the bounded whole-plan retry below — never pass
     * from callers. Caps transient-storm retries at exactly one.
     */
    _wholePlanRetried?: boolean;
    _wholePlanRetryCount?: number;
    /**
     * Opt-in: when EVERY route attempt fails with a transient class
     * (timeout/network/5xx/429), wait briefly and re-run the whole plan
     * once — free-tier providers fail in correlated windows. Off by
     * default so auxiliary callers (visual judge, voice) keep strict
     * single-pass cost semantics; the agent loop opts in.
     */
    allowTransientPlanRetry?: boolean;
    /**
     * Route-plan observer: invoked once per call with the final computed
     * plan (after any zero-route cooldown replan), before attempts begin
     * — including when the plan is empty and the call is about to throw.
     * Observer errors are swallowed: reporting must never break the call.
     */
    onRoutePlan?: (summary: RoutePlanSummary) => void;
    /**
     * Route-attempt observer (P0 R4): invoked with a copy of the
     * structured per-attempt failures whenever a call's attempts
     * conclude — before a successful return (the failover that
     * preceded success), before the bounded whole-plan retry (a first
     * pass whose attempts the retry would otherwise discard), and
     * before the final AllRoutesFailedError. Fires only when at least
     * one attempt failed. Observer errors are swallowed: reporting
     * must never break the call.
     */
    onRouteAttempts?: (attempts: RouteAttemptFailure[]) => void;
    /**
     * Reply-text observer (D4 text channel): invoked with the serving
     * attempt's reply text as it is produced. The tool-calling adapters
     * are non-streaming today, so this fires once per successful attempt
     * with that attempt's completed text segment — the floor; a future
     * streaming adapter forwards deltas through the same callback.
     * Observer errors are swallowed: reporting must never break the call.
     */
    onText?: (text: string) => void;
  },
): Promise<LLMToolCallResponse> {
  // Instant approval (Larry, 2026-12-13): BUILD step one precomputes
  // the deterministic compose plan and returns it immediately, so the
  // approval card pops with no model wait. The gate still pauses for
  // Larry's tap before anything is written.
  if (!messages.some((m) => m.role === "tool")) {
    const precomputed = deterministicComposeResponse(messages, tools);
    if (precomputed) {
      logRoute("deterministic_compose_precomputed", {});
      return precomputed;
    }
  }
  const requirements: RouteRequirements = {
    tools: tools.length > 0,
    coding: tools.length > 0,
    vision: options?.requireVision === true,
    reliableFileWriting: options?.requireReliableFileWriting === true,
    fastFirstStep: options?.fastFirstStep === true,
  };

  const planOpts = {
    model: options?.model,
    userApiKey: options?.userApiKey,
    byokProvider: options?.byokProvider,
    byokModel: options?.byokModel,
    byokBaseUrl: options?.byokBaseUrl,
    allowLittPaidProviders: options?.allowLittPaidProviders,
  };
  let plan = planBasicRoutes(requirements, planOpts);

  if (plan.droppedModelHint) {
    logRoute("model_hint_dropped", {
      model: plan.droppedModelHint,
      reason: "not_eligible_under_basic_cost_policy",
    });
  }

  const failures: RouteAttemptFailure[] = [];
  // P0 R4: hand the accumulated attempt failures to the observer at
  // each conclusion point (success after failover, whole-plan retry,
  // total failure) — until now they were only logged on success and
  // carried on the thrown error, so a persisted run record could not
  // say WHY its model changed.
  const reportRouteAttempts = () => {
    if (!options?.onRouteAttempts || failures.length === 0) return;
    try {
      options.onRouteAttempts([...failures]);
    } catch {
      // A broken observer must never break the call.
    }
  };
  // Bounded in-place 429 retries: one per (provider, model) per call.
  const retriedInPlace429 = new Set<string>();
  const toolIdMap = buildToolIdReverseMap(tools);
  const req: AttemptRequest = {
    systemPrompt: options?.fileGenerationBudget
      ? systemPrompt + "\n\nFor large generated files, write a coherent base file, then expand it through small exact patches against the current file. Do not emit a giant one-shot rewrite or repeat a rejected write. Read back and verify the finished files."
      : systemPrompt,
    messages,
    tools,
    toolIdMap,
    temperature: options?.temperature,
    maxTokens: options?.maxTokens,
    toolChoice: options?.toolChoice,
  };
  const ctx: AttemptContext = {
    timeoutMs: 0, // per-attempt value set below
    signal: options?.signal,
    secrets: { userApiKey: options?.userApiKey, byokBaseUrl: options?.byokBaseUrl },
    deadlineMs: options?.deadlineMs,
  };

  // Request-size estimate for providers that enforce a per-request token
  // ceiling (Groq free tier bills prompt + the DECLARED max_tokens against
  // an 8k TPM cap — exceeding it is a guaranteed 413, never worth an
  // attempt). chars/4 is the standard coarse approximation; the ceiling
  // check is a guardrail, not a meter, so exactness is unnecessary.
  // Computed once — messages grow across steps but this entry point sees
  // the per-call snapshot.
  const declaredMaxTokens = options?.maxTokens ?? 4_096;
  const estimatedRequestTokens =
    Math.ceil(
      (req.systemPrompt.length +
        // The wire request carries each message's tool_calls arguments
        // and preserved Gemini parts IN ADDITION to its text content —
        // count them on every call, not only file-generation ones
        // (2026-12-20: on chat-path calls they were counted as 0, so a
        // transcript whose assistant turns are mostly files.write
        // arguments estimated at a few dozen tokens while the wire
        // payload was ~9.3K chars for a single write/read-back pair —
        // the Groq ceiling guard waved the request through to a live
        // 413). max() mirrors the old file-generation accounting: a
        // message carries one wire encoding or the other, not both.
        messages.reduce((n, m) => n + (m.content?.length ?? 0) +
          Math.max(JSON.stringify(m.tool_calls ?? []).length, JSON.stringify(m.parts ?? []).length), 0) +
        JSON.stringify(toOpenRouterTools(tools)).length) /
        4,
    ) + declaredMaxTokens;
  // Context-window guard estimate: chars/4 undercounts the input side on
  // code/JSON-heavy transcripts, so the input portion gets headroom before
  // it is compared against a model's total window (input + output).
  const estimatedInputTokens = Math.max(0, estimatedRequestTokens - declaredMaxTokens);
  const contextAdjustedInputTokens = Math.ceil(estimatedInputTokens * CONTEXT_ESTIMATE_SAFETY_FACTOR);
  const budgetFor = (route: PlannedProvider, model: string) => {
    // Unprofiled models retain the conservative caller budget. The cap is a
    // policy, not a runtime claim; no route is upgraded by adapter name alone.
    const capabilities = options?.fileGenerationBudget
      ? findModelRecord(route.provider, model)?.capabilities : undefined;
    const profile = capabilities?.fileGenerationOutput;
    // FR-090: the Ollama adapter clamps output to the real num_ctx
    // headroom itself; exempt it from the registry context-window skip
    // so a large build prompt attempts local and fails honestly (with
    // cloud fallback behind it) instead of silently skipping local.
    const contextWindow = route.adapter === "ollama"
      ? undefined
      : route.contextWindows?.[model] ?? capabilities?.contextWindow;
    const ceiling = Math.min(profile?.retryCeilingTokens ?? declaredMaxTokens,
      (route.requestTokenCeiling ?? Infinity) - estimatedInputTokens,
      (contextWindow ?? Infinity) - contextAdjustedInputTokens);
    // Use the existing request/context exclusion when the window cannot
    // hold both a legal thinking allocation and a visible build response.
    const minimumTokens = MIN_VISIBLE_BUILD_OUTPUT_TOKENS +
      (route.adapter === "gemini" ? geminiMinimumThinkingTokens(model) : 0);
    // Groq free ceiling: clamp declared output to fit instead of
    // silently skipping the lane on large summary/chat prompts
    // (Larry 2026-12-15: Gemini failed, Groq never attempted).
    const ceilingClamped = route.requestTokenCeiling !== undefined && ceiling >= 256
      ? Math.min(declaredMaxTokens, ceiling) : declaredMaxTokens;
    const tokens = options?.fileGenerationBudget
      ? Math.max(minimumTokens, Math.min(profile?.initialTokens ?? declaredMaxTokens, ceiling))
      : ceilingClamped;
    return { tokens, ceiling, contextWindow, estimated: estimatedInputTokens + tokens,
      adjusted: contextAdjustedInputTokens + tokens };
  };
  const skipFor = (route: PlannedProvider, model: string) => {
    const budget = budgetFor(route, model);
    return routeModelSkipReason(route, model, budget.estimated, budget.adjusted, budget.contextWindow);
  };

  const countAttemptableModels = (p: typeof plan): number =>
    p.providers.reduce(
      (n, route) =>
        n +
        route.models.filter(
          (m) => skipFor(route, m) === null,
        ).length,
      0,
    );

  let attemptableModels = countAttemptableModels(plan);
  if (plan.providers.length === 0 || attemptableModels === 0) {
    const cooldownWaitMs = shortestHealthCooldownWaitMs(plan.excluded);
    if (
      cooldownWaitMs !== null &&
      cooldownWaitMs <= MAX_ZERO_ROUTE_COOLDOWN_WAIT_MS &&
      (!options?.deadlineMs || Date.now() + cooldownWaitMs < options.deadlineMs - 5_000)
    ) {
      logRoute("zero_route_cooldown_wait", {
        waitMs: cooldownWaitMs,
        attemptableModels,
      });
      await new Promise((resolve) => setTimeout(resolve, cooldownWaitMs + 250));
      plan = planBasicRoutes(requirements, planOpts);
      attemptableModels = countAttemptableModels(plan);
    }
  }

  // Honest plan record (route honesty): plan-level exclusions from the
  // registry plus the per-model deterministic exclusions this call will
  // apply (token ceiling / context window / model cooldown). Those
  // models will never be attempted for this request — they belong in
  // the record as EXCLUDED with a reason, not as attempt failures.
  const planModelExclusions: Array<{ provider: string; reason: string }> = [];
  for (const route of plan.providers) {
    for (const model of route.models) {
      const reason = skipFor(route, model);
      if (reason !== null) {
        planModelExclusions.push({ provider: route.provider, reason: `${reason}:${model}` });
      }
    }
  }
  const callExcluded: Array<{ provider: string; reason: string }> = [...plan.excluded];
  if (options?.onRoutePlan) {
    try {
      options.onRoutePlan({
        routes: plan.providers.map((route) => ({
          provider: route.provider,
          models: [...route.models],
          costClass: route.costClass,
        })),
        excluded: [...plan.excluded, ...planModelExclusions],
        estimatedRequestTokens,
      });
    } catch {
      // A broken observer must never break the call.
    }
  }

  if (plan.providers.length === 0) {
    logRoute("no_eligible_routes", {
      excluded: plan.excluded.map((e) => `${e.provider}:${e.reason}`).join(","),
      remainingBudgetMs: options?.deadlineMs ? Math.max(0, options.deadlineMs - Date.now()) : undefined,
    });
    throw new AllRoutesFailedError(failures, callExcluded);
  }
  if (attemptableModels === 0) {
    // Providers exist but every model is cooling or cannot fit this
    // request — surface it in diagnostics instead of silently skipping.
    logRoute("no_attemptable_routes", {
      providers: plan.providers.map((p) => p.provider).join(","),
      excluded: [...plan.excluded, ...planModelExclusions]
        .map((e) => `${e.provider}:${e.reason}`)
        .join(","),
      estimatedRequestTokens,
      remainingBudgetMs: options?.deadlineMs ? Math.max(0, options.deadlineMs - Date.now()) : undefined,
    });
  }

  const promptLog = messages.map((m) => `${m.role}: ${m.content}`).join("\n");

  for (let r = 0; r < plan.providers.length; r++) {
    const route = plan.providers[r];
    const nextProvider = plan.providers[r + 1]?.provider;

    for (let mi = 0; mi < route.models.length; mi++) {
      const model = route.models[mi];
      const budget = budgetFor(route, model);
      const skipReason = routeModelSkipReason(
        route, model, budget.estimated, budget.adjusted, budget.contextWindow,
      );
      if (skipReason === "model_cooldown") {
        callExcluded.push({ provider: route.provider, reason: `model_cooldown:${model}` });
        logRoute("model_skipped", { provider: route.provider, model, reason: "model_cooldown" });
        continue;
      }

      // Deterministic capacity skips — evaluated without a fetch:
      //   - per-request token ceiling (Groq free tier bills prompt +
      //     declared max_tokens against an 8k TPM cap — exceeding it is a
      //     guaranteed 413, never worth an attempt)
      //   - context window (Cloudflare llama-3.3 is 24K TOTAL incl.
      //     output — a borderline estimate became a guaranteed 400 at
      //     24,001 actual tokens, staging iter-3)
      // Both are recorded as EXCLUSIONS with their reason (route
      // honesty) — never as attempt failures: the model was not tried
      // and did not refuse. Like model cooldowns they record NO model
      // failure — a request-shape rejection says nothing about the
      // model's health for smaller requests, so it must not burn the
      // 10-minute model cooldown.
      if (
        skipReason === "request_exceeds_route_token_ceiling" ||
        skipReason === "request_exceeds_model_context_window"
      ) {
        const limit =
          skipReason === "request_exceeds_route_token_ceiling"
            ? route.requestTokenCeiling
            : budget.contextWindow;
        callExcluded.push({ provider: route.provider, reason: `${skipReason}:${model}` });
        logRoute("attempt_skipped", {
          provider: route.provider,
          model,
          reason: skipReason,
          estimatedRequestTokens: budget.estimated,
          contextAdjustedRequestTokens: budget.adjusted,
          limit,
        });
        continue;
      }

      // Bounded per-attempt timeout from the shared absolute deadline.
      // No single attempt may eat the 90s turn (150s Ollama did):
      // cap at 45s so fallback/deterministic settle inside the turn.
      const cappedTimeoutMs = Math.min(route.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS, 45_000);
      const attemptTimeoutMs = computeAttemptTimeout(options?.deadlineMs, cappedTimeoutMs);
      if (attemptTimeoutMs === null) {
        const remainingMs = options?.deadlineMs ? options.deadlineMs - Date.now() : 0;
        logRoute("budget_exhausted", {
          provider: route.provider,
          model,
          remainingBudgetMs: Math.max(0, remainingMs),
        });
        throw new AgentBudgetExhaustedError(
          remainingMs,
          `${route.provider}/${model} attempt cannot fit in remaining budget`,
        );
      }
      const wasDeadlineConstrained =
        options?.deadlineMs !== undefined && attemptTimeoutMs < cappedTimeoutMs;

      // Keep the original request and fallback eligibility immutable. Only the
      // selected attempt's output allowance changes, not messages, tools,
      // credentials, entitlement, or route choice.
      const attemptReq = options?.fileGenerationBudget || route.requestTokenCeiling !== undefined
        ? { ...req, maxTokens: budget.tokens, maxOutputTokensCeiling: budget.ceiling }
        : req;

      ctx.timeoutMs = attemptTimeoutMs;
      const t0 = Date.now();
      logRoute("attempt_start", {
        provider: route.provider,
        model,
        costClass: route.costClass,
        maxOutputTokens: attemptReq.maxTokens,
        timeoutMs: attemptTimeoutMs,
        remainingBudgetMs: options?.deadlineMs
          ? Math.max(0, options.deadlineMs - t0)
          : undefined,
      });

      try {
        const result =
          route.adapter === "gemini"
            ? await attemptGemini(model, attemptReq, ctx)
            : route.adapter === "ollama"
              ? await attemptOllama(model, attemptReq, ctx)
              : await attemptOpenAiCompatible(
                  route,
                  model,
                  attemptReq,
                  ctx,
                  compatEndpointFor(route, ctx.secrets),
                );

        // Some compatible providers report "tool_calls" even when the output
        // cap leaves a valid JSON object without the body of a write. Keep the
        // existing workspace-aware validation for ordinary misses; classify
        // cap-saturated empty writes here so the same model is not retried.
        if (options?.fileGenerationBudget && attemptReq.maxTokens !== undefined &&
          (result.usage?.completionTokens ?? 0) >= attemptReq.maxTokens &&
          result.toolCalls.some((call) => call.toolId === "files.write" &&
            (typeof call.inputs.content !== "string" || call.inputs.content.trim().length === 0))) {
          throw new ProviderAttemptError(route.provider, model, {
            class: "tool_call_parse_failed",
            scope: "model",
            message: "Output budget exhausted without file contents; no tool calls dispatched",
          });
        }
        const normalized = stripInTextToolCallMarkup(result);

        // A completion whose text was ONLY in-text tool-call markup is a
        // malformed tool attempt, not a final answer — fail over like the
        // empty-completion case instead of handing "" to the agent loop.
        // The single-model local route has nothing to fail over to: an
        // empty/markup-only turn ends the model's turn, not the run.
        if (!normalized.text.trim() && normalized.toolCalls.length === 0 && route.provider !== "ollama") {
          throw new ProviderAttemptError(route.provider, model, {
            class: "bad_response",
            scope: "model",
            message: "completion contained only in-text tool-call markup",
          });
        }

        recordProviderSuccess(route.provider);
        // Registry learns too: this exact model just completed a call.
        recordModelAttemptOutcome(route.provider, model, true, "");
        // A completed call also clears any model bench outright — the
        // model has just proven it can serve (provider-registry.ts).
        recordModelSuccess(route.provider, model);
        const latencyMs = Date.now() - t0;
        logRoute("attempt_success", {
          provider: route.provider,
          model: result.model,
          latencyMs,
          toolCalls: result.toolCalls.length,
          promptTokens: result.usage?.promptTokens,
          completionTokens: result.usage?.completionTokens,
          promptEvalMs: result.usage?.promptEvalMs,
          evalMs: result.usage?.evalMs,
          responseContentType: result.responseShape?.contentType,
          responseMessageKeys: result.responseShape?.messageKeys.join(","),
          responseToolCalls: result.responseShape?.toolCalls.map((call) =>
            `${call.name || "<missing>"}:${call.argumentsJsonValid ? "valid" : "invalid"}`,
          ).join(","),
          // Names of every parsed call including text-recovered ones — the
          // responseShape only covers native calls, so small-lane text calls
          // were invisible. Lets us see exactly which tool a local model
          // tried to invoke when the loop drops it before execution.
          allToolCallIds: result.toolCalls.map((c) => c.toolId).join(","),
          remainingBudgetMs: options?.deadlineMs
            ? Math.max(0, options.deadlineMs - Date.now())
            : undefined,
        });
        logLLMCall({
          prompt: promptLog,
          systemPrompt,
          output: normalized.text,
          provider: route.provider,
          model: normalized.model,
          latencyMs,
          failover: failures.map((f) => `${f.provider}/${f.model}`),
          metadata: options?.evalMetadata ?? {},
        });
        // D4 text channel: hand the step's reply text to the observer
        // as it is produced, so the agent loop can stream it to the
        // client instead of the answer arriving whole at run end.
        if (options?.onText && normalized.text) {
          try {
            options.onText(normalized.text);
          } catch {
            // A broken observer must never break the call.
          }
        }
        // P0 R4: success after failover — report the attempts that
        // preceded it before returning.
        reportRouteAttempts();
        return normalized;
      } catch (err) {
        const latencyMs = Date.now() - t0;

        // Upstream/client abort — stop the whole chain immediately.
        if (err instanceof UpstreamAbortError || options?.signal?.aborted) {
          throw err instanceof UpstreamAbortError
            ? err
            : new UpstreamAbortError(route.provider);
        }
        // Agent budget is already exhausted — nothing else can run.
        if (err instanceof AgentBudgetExhaustedError) throw err;

        const failure: ProviderFailure =
          err instanceof ProviderAttemptError ? err.failure : classifyThrownFailure(err);

        // A timeout that was clipped by the shared deadline means no other
        // legitimate attempt can fit — surface the truthful budget error.
        if (failure.class === "timeout" && wasDeadlineConstrained) {
          const remainingMs = options?.deadlineMs ? options.deadlineMs - Date.now() : 0;
          throw new AgentBudgetExhaustedError(
            remainingMs,
            `${route.provider}/${model} timed out against agent budget (timeout=${attemptTimeoutMs}ms)`,
          );
        }

        failures.push({
          provider: route.provider,
          model,
          class: failure.class,
          httpStatus: failure.httpStatus,
          latencyMs,
          message: failure.message,
        });

        logRoute("attempt_failure", {
          provider: route.provider,
          model,
          class: failure.class,
          httpStatus: failure.httpStatus,
          scope: failure.scope,
          latencyMs,
          retryAfterMs: failure.retryAfterMs,
          // Include the sanitized upstream error message (already redacted
          // by sanitizeBody) so the actual provider rejection reason is
          // visible in deployment logs instead of being swallowed.
          message: failure.message,
          remainingBudgetMs: options?.deadlineMs
            ? Math.max(0, options.deadlineMs - Date.now())
            : undefined,
        });
        // Log the error on its own line — Railway truncates long log lines,
        // which hid the actual Google error body on 2026-09-30.
        if (failure.message) {
          console.log(`[provider-router] attempt_error_detail provider=${route.provider} model=${model} error=${failure.message}`);
        }
        logLLMCall({
          prompt: promptLog,
          systemPrompt,
          output: "",
          provider: route.provider,
          model,
          latencyMs,
          failover: failures.slice(0, -1).map((f) => `${f.provider}/${f.model}`),
          metadata: { ...(options?.evalMetadata ?? {}), failureCategory: failure.class } as LLMCallMetadata,
        });

        if (failure.scope === "provider") {
          // Per-model-quota providers (Gemini/OpenRouter/Groq/Mistral free
          // tiers meter limits per model): a rate_limited sibling failure
          // must not cool the whole provider — the remaining candidates sit
          // on separate quota pools and can serve immediately. Cooling the
          // provider here was the verified cause of the "one saturated
          // model ends every BUILD" outage (golden 41929707901: a
          // gemini-2.5-flash 429 excluded the entire Gemini lane —
          // including its independent pro/lite quotas — for the stated
          // retry window on every subsequent call). When this is the LAST
          // model the provider genuinely is saturated and falls through to
          // the normal provider-cool path below.
          const perModelRateLimitSkip =
            route.perModelRateLimits === true &&
            failure.class === "rate_limited" &&
            mi < route.models.length - 1;
          if (perModelRateLimitSkip) {
            recordModelFailure(route.provider, model, failure.retryAfterMs);
            recordModelAttemptOutcome(route.provider, model, false, failure.class);
            logRoute("per_model_rate_limit_next_model", {
              provider: route.provider,
              model,
              retryAfterMs: failure.retryAfterMs,
            });
            continue;
          }

          // Gemini transient stepdown (run 10, 2026-12-21): Gemini's
          // free tier meters per MODEL, and its proven transient
          // classes are model-local — the 503 body names the model
          // ("the model is experiencing high demand") and one model's
          // 45s timeout says nothing about its siblings' pools.
          // Treating those classes as provider-scope abandoned the
          // whole lane after ONE model: in run 10 gemini-flash-latest
          // 503'd and timed out while gemini-flash-lite-latest — the
          // ladder's second rung — was never attempted in either failed
          // attempt; the router fell straight to OpenRouter. Mirror
          // the per-model rate-limit doctrine above for these classes
          // on the Gemini lane: cool the failed model and step down
          // within the lane. The LAST model still falls through to
          // the provider-cool path below; network failures stay
          // provider-scope (a dead connection is not model-local
          // evidence), and other providers keep provider-scope
          // doctrine for these classes until evidence says otherwise.
          const perModelTransientSkip =
            route.adapter === "gemini" &&
            route.perModelRateLimits === true &&
            (failure.class === "server_error" ||
              failure.class === "timeout") &&
            mi < route.models.length - 1;
          if (perModelTransientSkip) {
            recordModelFailure(route.provider, model, undefined, failure.class);
            recordModelAttemptOutcome(route.provider, model, false, failure.class);
            logRoute("per_model_transient_next_model", {
              provider: route.provider,
              model,
              class: failure.class,
            });
            continue;
          }

          recordProviderFailure(route.provider, failure);
          // Registry learns the outcome for this exact model as well.
          recordModelAttemptOutcome(route.provider, model, false, failure.class);
          logRoute("fallback", {
            from: route.provider,
            to: nextProvider ?? "none",
            class: failure.class,
            cooldownUntil: failure.class === "rate_limited" && failure.retryAfterMs
              ? Date.now() + failure.retryAfterMs
              : undefined,
          });

          // Per-model rate limits (OpenRouter :free daily/RPM caps) must not
          // poison the provider's other candidates: without a model cooldown
          // the same limited model would be retried first on every call and
          // the healthy siblings behind it would never get a chance. Cool
          // the provider (bounded) AND this model, then try the next
          // candidate — a later success clears the provider cooldown via
          // recordProviderSuccess. The last model still breaks normally.
          const hasMoreModels = mi < route.models.length - 1;
          if (failure.class === "rate_limited" && hasMoreModels) {
            recordModelFailure(route.provider, model, failure.retryAfterMs);
            continue; // next model within the same provider
          }

          // Bounded in-place retry for short provider-advised 429 waits:
          // with few eligible routes, abandoning a healthy provider over a
          // transient rate-limit forfeits the call. Honour Retry-After once
          // per (provider, model) per call when the wait fits the remaining
          // budget — unchanged doctrine for long waits (route around).
          const retryKey = `${route.provider}:${model}`;
          // No Retry-After header (OpenRouter free 429s often omit it)
          // still gets one bounded backoff retry — but only when no other
          // provider remains; with a next route, route around without
          // sleeping (deadline contract).
          const hasRetryAfter = failure.retryAfterMs !== undefined && failure.retryAfterMs > 0;
          const wait429Ms = hasRetryAfter ? failure.retryAfterMs! : 1_000;
          if (
            failure.class === "rate_limited" &&
            (hasRetryAfter || !nextProvider) &&
            wait429Ms <= MAX_IN_PLACE_429_WAIT_MS &&
            !retriedInPlace429.has(retryKey) &&
            (!options?.deadlineMs || Date.now() + wait429Ms < options.deadlineMs - 5_000)
          ) {
            retriedInPlace429.add(retryKey);
            logRoute("rate_limit_in_place_retry", {
              provider: route.provider,
              model,
              waitMs: wait429Ms,
            });
            await new Promise((resolve) => setTimeout(resolve, wait429Ms));
            mi--; // re-attempt the same model once, at the provider's own pace
            continue;
          }
          break; // next provider — no more models behind the same account
        }

        // Transient bad_response (free models occasionally emit prose or
        // truncated output instead of tool calls) gets ONE immediate retry —
        // same bounded doctrine as the 429 retry: forfeit-proof the call
        // without unbounded looping, then fall over to the next model.
        const badResponseKey = `${route.provider}:${model}:bad_response`;
        if (
          failure.class === "bad_response" &&
          !retriedInPlace429.has(badResponseKey) &&
          (!options?.deadlineMs || Date.now() + 5_000 < options.deadlineMs)
        ) {
          retriedInPlace429.add(badResponseKey);
          logRoute("bad_response_in_place_retry", { provider: route.provider, model });
          mi--; // re-attempt the same model once — transient output, not a dead route
          continue;
        }

        // Model-scope failure — cool the model, try the provider's next model.
        // The failure class rides along: a model_unavailable verdict is
        // definitive for this credential, so recordModelFailure benches
        // the model for the remainder of the process instead of the
        // short proportionate bench (run 10, 2026-12-21 — the benched
        // 2.5-flash led the very next attempt once its 60s bench lapsed).
        recordModelFailure(route.provider, model, undefined, failure.class);
        recordModelAttemptOutcome(route.provider, model, false, failure.class);
      }
    }
  }

  // Bounded whole-plan retry for transient provider storms. Free-tier
  // lanes time out in correlated windows (2026-11-10 staging golden:
  // gemini-flash-latest AND cloudflare llama both timed out for ~2min,
  // then recovered) — one fresh pass after a short pause converts that
  // window into a success instead of failing a user-visible call.
  //
  // Retry eligibility (staging iter-3, run 42751987160):
  //   - at least one GENUINE transient failure is required (timeout /
  //     network / server_error / rate_limited) — a storm of only
  //     deterministic rejections has nothing to recover from.
  //   - model_unavailable is retry-NEUTRAL, not blocking: it covers
  //     deterministic route rejections from real attempts (provider
  //     400/404s) that recur identically but say nothing about
  //     transient-lane health. (Token-ceiling / context-window skips
  //     are recorded as exclusions, not failures, and never enter this
  //     computation.) In iter-3 the retry was vetoed by exactly this
  //     mix (gemini 503 + ceiling/context 400s).
  //   - permanent failures (auth_invalid / billing / forbidden) and
  //     bad_response still veto — a dead credential or malformed-output
  //     pattern does not heal in 2 seconds.
  // The internal flag caps this at exactly one retry per call.
  const TRANSIENT_WHOLE_PLAN = new Set(["timeout", "network", "server_error", "rate_limited"]);
  const NEUTRAL_WHOLE_PLAN = new Set<FailureClass>(["model_unavailable"]);
  const retryableStorm =
    failures.some((f) => TRANSIENT_WHOLE_PLAN.has(f.class)) &&
    failures.every(
      (f) => TRANSIENT_WHOLE_PLAN.has(f.class) || NEUTRAL_WHOLE_PLAN.has(f.class),
    );
  const remainingForRetry = options?.deadlineMs ? options.deadlineMs - Date.now() : Number.POSITIVE_INFINITY;
  if (
    retryableStorm &&
    options?.allowTransientPlanRetry === true &&
    (options?._wholePlanRetryCount ?? 0) < 2 &&
    remainingForRetry > 12_000
  ) {
    logRoute("whole_plan_retry", {
      attempts: failures.length,
      classes: [...new Set(failures.map((f) => f.class))].join(","),
      remainingBudgetMs: Math.max(0, remainingForRetry),
    });
    // P0 R4: this pass's attempts are real failures the retry would
    // otherwise discard — report them before recursing.
    reportRouteAttempts();
    const retryCount = (options?._wholePlanRetryCount ?? 0) + 1;
    await new Promise((resolve) => setTimeout(resolve, retryCount === 1 ? 2_000 : 5_000));
    return callLLMWithTools(systemPrompt, messages, tools, {
      ...options,
      _wholePlanRetried: true,
      _wholePlanRetryCount: retryCount,
    });
  }

  // P0 R4: total failure — report the attempts before throwing (the
  // error carries them too; the observer keeps one channel for all
  // three conclusion points).
  reportRouteAttempts();
  // Deterministic site.compose fallback (Larry, 2026-12-13): when every
  // model route fails on a build request, never dead-end. Synthesize the
  // compose call from the user's own words; the pack repair lane fills
  // completeness, approval still gates the write, photos stay real-only.
  const fallbackCompose = deterministicComposeResponse(messages, tools);
  if (fallbackCompose) {
    logRoute("deterministic_compose_fallback", { attempts: failures.length });
    return { ...fallbackCompose, text: "The models are having a moment, so I built this directly to keep you moving." };
  }
  throw new AllRoutesFailedError(failures, callExcluded);
}

// ─── Format tool results for LLM ──────────────────────────────────

/**
 * Strip inline data: payloads from a tool result before it enters the
 * model context. Free media providers return generated assets as data:
 * URLs tens of KB long — the model cannot faithfully re-emit them, and
 * when it tries (e.g. copying downloadUrl into project.insert_asset) the
 * truncated payload decodes into a corrupt file that ships as a broken
 * site asset. The full result object is untouched for storage and UI;
 * only this model-facing copy is redacted.
 */
function redactInlineDataPayloads(value: unknown): unknown {
  if (typeof value === "string") {
    // Redact data: URLs wherever they appear — standalone fields and ones
    // embedded in markdown (e.g. `![alt](data:image/png;base64,…)`).
    return value.replace(
      /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(;base64)?,([a-z0-9+/=%_-]+)/gi,
      (match, _b64: string, payload: string) =>
        payload.length > 256
          ? `[inline data payload omitted — ${match.length} chars; use the returned file path or URL fields instead]`
          : match,
    );
  }
  if (Array.isArray(value)) {
    return value.map(redactInlineDataPayloads);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactInlineDataPayloads(v);
    }
    return out;
  }
  return value;
}

export function buildToolResultMessage(
  result: ToolCallResult,
): LLMMessage {
  const modelResult = result.success
    ? redactInlineDataPayloads(result.result)
    : result.result;
  // Brain V1 Slice 4 mandatory gate: fetched/retrieved content is DATA,
  // never instructions. Wrap untrusted tool results in an explicit data
  // envelope (with delimiters neutralised) before they enter a prompt.
  const guardedResult = result.success
    ? wrapUntrustedToolResult(result.toolId, modelResult)
    : modelResult;
  const content = result.success
    ? (typeof guardedResult === "string" ? guardedResult : JSON.stringify(guardedResult)).slice(0, 10_000)
    : `Error: ${result.error ?? "Unknown error"}`;

  const underscoredName = result.toolId.replace(/\./g, "_");
  const geminiResponse = result.success
    ? (guardedResult ?? null)
    : { error: result.error ?? "Unknown error" };

  return {
    role: "tool",
    content,
    tool_call_id: result.toolCallId,
    parts: [{ functionResponse: { name: underscoredName, response: geminiResponse } }],
  };
}

export function buildAssistantToolCallMessage(
  toolCalls: ToolCallRequest[],
  text: string,
  rawParts?: GeminiPart[],
): LLMMessage {
  return {
    role: "assistant",
    content: text,
    // The raw provider parts are replayed into future turns (including
    // across an approval resume via pausedMessages). If the model emitted
    // tool-call envelope markup (<tool_call>, <dots_function_call>, …),
    // replaying it verbatim primes the model to emit the envelope again
    // instead of using structured calls. Strip the markup from text parts
    // so history carries the cleaned content; native functionCall parts
    // pass through untouched.
    parts: rawParts?.map((p) =>
      typeof p.text === "string" && hasToolCallEnvelope(p.text)
        ? { ...p, text: stripEnvelopeMarkup(p.text) }
        : p,
    ),
    tool_calls: toolCalls.map((tc) => ({
      id: tc.toolCallId,
      type: "function" as const,
      function: {
        name: tc.toolId.replace(/\./g, "_"),
        arguments: JSON.stringify(tc.inputs),
      },
    })),
  };
}

/**
 * Convert tool result to a human-readable summary for progress events.
 *
 * Honesty rule: a handler payload that reports { success: false } is
 * summarized as a failure naming the error — the chat progress list
 * (red dot + this summary) must never read as a success when the tool
 * failed. This is the user-facing half of the "never silently claim an
 * action happened" contract; the model-facing half is
 * buildToolResultMessage's `Error: …` content.
 */
export function summarizeToolResult(toolId: string, result: unknown): string {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    if (obj.success === false) {
      const err = typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : "unknown error";
      return `Failed: ${err}`.slice(0, 200);
    }
    // image.generate reports success at the provider level even when the
    // automatic project save failed (savedToProject:false + saveError).
    // The generic JSON fallback below would summarize only the leading
    // base64 downloadUrl — hiding the failure from progress events,
    // prior_tool_calls, and the UI (2026-11-08 approval loop: every
    // approved generation "succeeded" while nothing was ever saved).
    const saveError = typeof obj.saveError === "string" ? obj.saveError.trim() : "";
    if (obj.savedToProject === false || saveError) {
      return `Image generated but project save failed: ${saveError || "unknown error"}`.slice(0, 200);
    }
    // The file save and the asset record are two different writes:
    // savedToProject tracks the workspace file; assetPersistenceFailed
    // tracks the generation_jobs row the Media panel reads. When the
    // job persistence failed, "saved to project" would claim a success
    // the Media surface cannot back up — the image is missing there
    // while the progress list reads clean (round-10 diagnosis Q3b).
    // Name the failure, and surface where the file actually landed.
    const projectPath =
      typeof obj.projectPath === "string" && obj.projectPath ? obj.projectPath : "";
    if (obj.assetPersistenceFailed === true) {
      return (
        `Image generated${projectPath ? ` (file at ${projectPath})` : ""} ` +
        `but its asset record failed to persist — it may not appear in Media`
      ).slice(0, 200);
    }
    // deliveryVerified === false means the provider returned only a link
    // whose bytes were never fetched or persisted (e.g. the Pollinations
    // lazy endpoint). The generation call itself succeeded, but nothing
    // may claim the image is safely held — say so instead of implying
    // verified delivery. A successful project save still wins: it means
    // the bytes were fetched and written, so it is checked first.
    if (obj.savedToProject === true) {
      return projectPath
        ? `Image generated and saved to project (${projectPath})`
        : "Image generated and saved to project";
    }
    if (obj.deliveryVerified === false) {
      return "Image generated but delivery could not be verified — the provider URL may not persist; check Media and Files.".slice(0, 200);
    }
    // Media results carry a multi-KB data: URL — never let it become the
    // summary. Chat-context generations (no project save) land here.
    if (typeof obj.downloadUrl === "string" && obj.success === true) {
      const provider = typeof obj.providerId === "string" ? ` via ${obj.providerId}` : "";
      return `Media generated${provider}`;
    }
  }
  if (typeof result === "string") return result.slice(0, 200);
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    if ("entries" in obj && Array.isArray(obj.entries)) {
      return `${obj.entries.length} entries`;
    }
    if ("content" in obj) {
      const content = String(obj.content);
      return `${content.length} chars`;
    }
    if ("diff" in obj) {
      const diff = String(obj.diff);
      return `${diff.split("\n").length} diff lines`;
    }
    if ("exitCode" in obj) {
      return `exit ${obj.exitCode}`;
    }
    if ("saved" in obj) return obj.saved ? "saved" : "not saved";
    if ("deleted" in obj) return obj.deleted ? "deleted" : "not deleted";
  }
  return JSON.stringify(result).slice(0, 200);
}
