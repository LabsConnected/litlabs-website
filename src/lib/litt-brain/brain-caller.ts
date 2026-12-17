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

/** A systemPromptPrefix is a short identity line, never anything close to
 *  this — guards against a misbehaving or compromised endpoint handing
 *  back an oversized body that would otherwise be buffered in full. */
const MAX_BRAIN_RESPONSE_BYTES = 65_536;

export interface BrainCallSuccess {
  ok: true;
  systemPromptPrefix: string;
}

export interface BrainCallFailure {
  ok: false;
  reason: string;
}

export type BrainCallResult = BrainCallSuccess | BrainCallFailure;

/**
 * Reads a response body up to maxBytes, bounded by signal for the whole
 * read (not just until headers arrive) — a slow-drip or stalled body
 * must not be able to hang the caller past the timeout that already
 * bounds the request.
 */
async function readBodyWithLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    return { ok: false, reason: `Brain Reader response too large (${contentLength} bytes).` };
  }

  const readPromise = (async () => {
    if (!response.body) {
      const text = await response.text();
      if (text.length > maxBytes) throw new Error("too large");
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("too large");
        }
        chunks.push(value);
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf-8");
  })();
  // Never let the orphaned read (if the abort race below wins) surface as
  // an unhandled rejection.
  readPromise.catch(() => {});

  const abortPromise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new Error("timed out"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
  });

  try {
    const text = await Promise.race([readPromise, abortPromise]);
    return { ok: true, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "too large") {
      return { ok: false, reason: `Brain Reader response too large (over ${maxBytes} bytes).` };
    }
    return { ok: false, reason: `Brain Reader response read failed: ${message}` };
  }
}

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

  try {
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
    }

    if (!response.ok) {
      return { ok: false, reason: `Brain Reader responded ${response.status}.` };
    }

    // The timer (and its abort signal) must keep covering the body read —
    // a stalled or slow-drip body must not be able to hang past timeoutMs
    // just because the headers already arrived.
    const bodyResult = await readBodyWithLimit(response, MAX_BRAIN_RESPONSE_BYTES, controller.signal);
    if (!bodyResult.ok) return bodyResult;

    let body: unknown;
    try {
      body = JSON.parse(bodyResult.text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `Brain Reader response was not valid JSON: ${message}` };
    }

    const prefix = (body as { systemPromptPrefix?: unknown } | null)?.systemPromptPrefix;
    if (typeof prefix !== "string" || !prefix.trim()) {
      return { ok: false, reason: "Brain Reader response had no systemPromptPrefix." };
    }

    return { ok: true, systemPromptPrefix: prefix };
  } finally {
    clearTimeout(timer);
  }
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
