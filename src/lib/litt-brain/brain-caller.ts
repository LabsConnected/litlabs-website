/**
 * LiTT Brain caller — the authorized server-side call to the n8n "LiTT
 * Brain Reader" webhook. Holds no key itself; reads it from
 * LITT_BRAIN_KEY (server-side env var on the www service, set directly in
 * Railway — never pasted here) and sends it only as the X-LiTT-Brain-Key
 * header, never in the URL, never logged.
 *
 * Every failure mode (no key, non-OK response, malformed body, network
 * error) returns a named, typed failure — never a thrown exception and
 * never a result that looks like success. Callers decide what to do
 * without the Brain (proceed without the prefix); this module never
 * fakes one.
 */

const BRAIN_READER_URL =
  "https://n8n-production-313dbc71.up.railway.app/webhook/litt-brain-reader";

export interface BrainCallSuccess {
  ok: true;
  systemPromptPrefix: string;
}

export interface BrainCallFailure {
  ok: false;
  reason: string;
}

export type BrainCallResult = BrainCallSuccess | BrainCallFailure;

export async function fetchBrainPrefix(options?: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<BrainCallResult> {
  const key = process.env.LITT_BRAIN_KEY;
  if (!key) {
    return { ok: false, reason: "LITT_BRAIN_KEY is not configured on this service." };
  }

  const doFetch = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await doFetch(BRAIN_READER_URL, {
      method: "POST",
      headers: { "X-LiTT-Brain-Key": key, "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Brain Reader request failed: ${message}` };
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return { ok: false, reason: `Brain Reader responded ${response.status}.` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Brain Reader response was not valid JSON: ${message}` };
  }

  const prefix = (body as { systemPromptPrefix?: unknown } | null)?.systemPromptPrefix;
  if (typeof prefix !== "string" || !prefix.trim()) {
    return { ok: false, reason: "Brain Reader response had no systemPromptPrefix." };
  }

  return { ok: true, systemPromptPrefix: prefix };
}

/**
 * Prepends the Brain's prefix onto an already-built prompt, in place.
 * A no-op on failure — the turn proceeds on the prompt exactly as built,
 * never a fake prefix, never blocked on the Brain being reachable.
 */
export function applyBrainPrefix(
  built: { systemPrompt: string; fullPrompt: string },
  result: BrainCallResult,
): void {
  if (!result.ok) return;
  built.systemPrompt = `${result.systemPromptPrefix}\n\n${built.systemPrompt}`;
  built.fullPrompt = `${result.systemPromptPrefix}\n\n${built.fullPrompt}`;
}
