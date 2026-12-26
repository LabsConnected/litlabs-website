/**
 * Brain V1 shared-context client (RC integration, additive + gated).
 *
 * Pulls GET /api/brain/context — the Slice 3 server endpoint — with the
 * same Clerk Bearer token the CLI already sends to /api/settings routes
 * (account-model-sync.ts pattern: non-throwing, reason-coded failures,
 * local state untouched on any failure).
 *
 * Deliberately NOT wired into CLI startup/cockpit in this pass: the
 * stable Windows/Android CLI keeps its current startup behavior until
 * precedence is proven on PC and Android (Brain V1 ledger bar). This
 * module is the tested client that wiring will call, gated OFF by
 * default (LITT_BRAIN_CONTEXT=1). When disabled, signed out, offline, or
 * the server errors, callers get a reason and fall back to local context
 * exactly as today — never a crash, never a paid fallback.
 */

import { getAppUrl } from "./auth/auth-config.js";
import { getAuthSession } from "./auth/auth-session.js";
import { RemoteUnavailableError } from "./remote-unavailable.js";

export interface BrainContextDecision {
  content: string;
  decidedAt: string;
  source: string;
}

export interface BrainContextPayload {
  project: { id: string; name: string };
  decisions: BrainContextDecision[];
  releaseState: {
    content: string;
    source: string;
    revision: string | null;
    updatedAt: string;
  } | null;
  openItems: Array<{ content: string; source: string; updatedAt: string }>;
  projectFacts: Array<{
    category: string;
    content: string;
    source: string;
    updatedAt: string;
  }>;
  /** Additive RC fields; null until brain_tasks migration is applied. */
  nextTasks:
    | Array<{
        title: string;
        status: string;
        priority: string | null;
        nextStep: string | null;
        blockedOn: string | null;
      }>
    | null;
  parkedTasks: Array<{ title: string; status: string }> | null;
  evidence:
    | Array<{
        subject: string;
        provenState: string | null;
        source: string;
        observedAt: string;
      }>
    | null;
  generatedAt: string;
}

export type BrainContextReason =
  | "disabled"
  | "signed_out"
  | "offline"
  | "http_error"
  | "auth_expired";

export type BrainContextResult =
  | { ok: true; context: BrainContextPayload }
  | { ok: false; reason: BrainContextReason; status?: number };

export interface BrainContextOptions {
  appUrl?: string;
  accessToken?: string;
  projectId?: string;
  budget?: number;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

export function brainContextEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.LITT_LOCAL_ONLY === "1" || env.LITT_LOCAL_MODE === "1") return false;
  return env.LITT_BRAIN_CONTEXT === "1";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isValidBrainContext(body: unknown): body is BrainContextPayload {
  if (!isRecord(body)) return false;
  if (!isRecord(body.project)) return false;
  if (typeof body.project.id !== "string" || typeof body.project.name !== "string") {
    return false;
  }
  if (!Array.isArray(body.decisions)) return false;
  if (!Array.isArray(body.openItems) || !Array.isArray(body.projectFacts)) return false;
  if (body.releaseState !== null && !isRecord(body.releaseState)) return false;
  if (typeof body.generatedAt !== "string") return false;
  return true;
}

/**
 * Fetch shared Brain context for session start. Never throws.
 */
export async function pullBrainContext(
  options: BrainContextOptions = {},
): Promise<BrainContextResult> {
  if (!brainContextEnabled(options.env)) {
    return { ok: false, reason: "disabled" };
  }

  let accessToken: string | null;
  if (options.accessToken) {
    accessToken = options.accessToken;
  } else {
    try {
      accessToken = await getAuthSession().getAccessTokenStrict();
    } catch (error) {
      if (error instanceof RemoteUnavailableError && error.reason === "auth_unavailable") {
        return { ok: false, reason: "offline" };
      }
      return { ok: false, reason: "auth_expired" };
    }
  }
  if (!accessToken) return { ok: false, reason: "signed_out" };

  const appUrl = options.appUrl ?? getAppUrl();
  const params = new URLSearchParams();
  if (options.projectId) params.set("projectId", options.projectId);
  if (options.budget) params.set("budget", String(options.budget));
  const query = params.toString();
  const fetchFn = options.fetchFn ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(`${appUrl}/api/brain/context${query ? `?${query}` : ""}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, reason: "offline" };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: response.status === 401 ? "auth_expired" : "http_error",
      status: response.status,
    };
  }

  const body = (await response.json().catch(() => null)) as unknown;
  if (!isValidBrainContext(body)) {
    return { ok: false, reason: "http_error" };
  }
  return { ok: true, context: body };
}

/**
 * Render shared context as a prompt block. Decisions and release state
 * first (never trimmed server-side), parked tasks named as parked, and
 * evidence states kept distinct. Bounded length for prompt budgets.
 */
export function formatBrainContextBlock(
  context: BrainContextPayload,
  maxChars = 4000,
): string {
  const lines: string[] = [
    `SHARED BRAIN CONTEXT — project ${context.project.name} (generated ${context.generatedAt}):`,
  ];
  for (const decision of context.decisions) {
    lines.push(`- Decision (${decision.decidedAt}): ${decision.content}`);
  }
  if (context.releaseState) {
    lines.push(
      `- Release state: ${context.releaseState.content} (source: ${context.releaseState.source}, updated ${context.releaseState.updatedAt})`,
    );
  }
  if (context.nextTasks && context.nextTasks.length > 0) {
    lines.push("Next actionable tasks:");
    for (const task of context.nextTasks) {
      lines.push(`- [${task.status}] ${task.title}`);
    }
  }
  if (context.parkedTasks && context.parkedTasks.length > 0) {
    lines.push(
      `Parked (never present as active): ${context.parkedTasks.map((t) => t.title).join("; ")}`,
    );
  }
  for (const item of context.openItems) {
    lines.push(`- Open item: ${item.content}`);
  }
  for (const record of context.evidence ?? []) {
    lines.push(
      record.provenState
        ? `- Evidence: ${record.subject} is ${record.provenState} per ${record.source} (${record.observedAt}). Claim only the proven state.`
        : `- Evidence: no record proves a state for ${record.subject}; treat status claims as unverified.`,
    );
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated to context budget]` : text;
}

/**
 * Session-start helper for CLI startup: pull + format in one call. Returns
 * the prompt block, or null when the gate is off, the user is signed out,
 * the network/server fails, or the body is malformed. Never throws, so a
 * caller can await it unconditionally — local context stays the fallback
 * and startup behavior is unchanged whenever the block is null.
 */
export async function getStartupBrainContextBlock(
  options: BrainContextOptions & { maxChars?: number } = {},
): Promise<string | null> {
  if (!brainContextEnabled(options.env)) return null;
  try {
    const result = await pullBrainContext(options);
    if (!result.ok) return null;
    return formatBrainContextBlock(result.context, options.maxChars ?? 4000);
  } catch {
    return null;
  }
}
