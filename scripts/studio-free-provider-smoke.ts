#!/usr/bin/env tsx
/**
 * Real free-provider smoke for the Studio LLM client.
 *
 * Exercises src/lib/llm.ts against REAL providers (no mock). It never prints,
 * logs, or persists API keys or provider error bodies. Only the configured
 * free/zero-cost routes are used: `category: "free"` (Gemini -> OpenRouter
 * free -> Groq, then the local Ollama tail when eligible). No litt_paid route
 * (OPENAI_API_KEY) is ever requested: allowLittPaidProviders stays false.
 *
 * Modes (STUDIO_SMOKE_MODE):
 *   - `website` (default): real website-brief generation + streaming +
 *     real mid-stream cancellation.
 *   - `failover`: forces the first chain entry to fail via a synthetic invalid
 *     Gemini key from the caller environment, and records whether the chain
 *     really failed over to another free provider.
 */
import { generateText, streamText } from "../src/lib/llm";

const MODE = process.env.STUDIO_SMOKE_MODE ?? "website";
const abortNoise: string[] = [];
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  abortNoise.push(redact(msg).slice(0, 200));
});
const WEBSITE_PROMPT =
  "Build the HTML for a single-page website for Maple Street Bakery, a neighborhood bakery in Springfield. " +
  "Return one complete HTML document with a header, hero, three feature cards, and a footer. " +
  "Use semantic HTML and inline CSS. No commentary outside the HTML.";

function redact(text: string): string {
  let out = text;
  for (const key of [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.OPENROUTER_API_KEY,
    process.env.GROQ_API_KEY,
  ]) {
    if (key && key.length > 6) out = out.split(key).join("[REDACTED]");
  }
  return out;
}

function excerpt(text: string, max = 180): string {
  return redact(text.replace(/\s+/g, " ").trim()).slice(0, max);
}

async function runWebsite(): Promise<void> {
  // 1) Real non-streaming generation through the free chain.
  const gen = await generateText(WEBSITE_PROMPT, {
    category: "free",
    task: "code",
    maxTokens: 2000,
    timeoutMs: 75_000,
  });
  const html = gen.text;
  const checks = {
    nonEmpty: html.trim().length > 0,
    hasHtmlTag: /<html[\s>]/i.test(html),
    mentionsBusiness: /Maple Street Bakery/i.test(html),
    mentionsSpringfield: /Springfield/i.test(html),
    hasInlineStyleOrCss: /<style[\s>]|style\s*=/i.test(html),
  };

  // 2) Real streaming through the free chain, collecting chunks.
  const chunks: string[] = [];
  const streamResult = await streamText(
    "In one short sentence, what makes a good bakery landing page headline?",
    (chunk) => chunks.push(chunk),
    { category: "free", task: "chat", maxTokens: 120, timeoutMs: 60_000 },
  );
  const streamed = chunks.join("");

  // 3) Real mid-stream cancellation: abort after the first chunk and require
  // the app client to surface an abort promptly instead of completing.
  const abortController = new AbortController();
  let firstChunkAt = 0;
  let abortedAt = 0;
  let chunksAfterAbort = 0;
  let cancelErrorName: string | null = null;
  let cancelErrorCode: string | null = null;
  const cancelStartedAt = Date.now();
  try {
    await streamText(
      "Write a detailed 500-word guide to choosing sourdough bread. Output prose only.",
      (chunk) => {
        if (abortController.signal.aborted) chunksAfterAbort += 1;
        if (firstChunkAt === 0 && chunk.length > 0) {
          firstChunkAt = Date.now();
          abortedAt = Date.now();
          abortController.abort(new DOMException("E2E caller abort", "AbortError"));
        }
      },
      {
        category: "free",
        task: "chat",
        maxTokens: 250,
        timeoutMs: 60_000,
        signal: abortController.signal,
      },
    );
  } catch (err) {
    cancelErrorName = err instanceof Error ? err.name : "non-error";
    cancelErrorCode = (err as { code?: string }).code ?? null;
  }
  const settledAt = Date.now();
  await new Promise((r) => setTimeout(r, 500));

  console.log(
    JSON.stringify(
      {
        mode: "website",
        mockActive: process.env.LITT_E2E_MOCK_LLM === "true",
        generation: {
          provider: gen.provider,
          model: gen.model,
          failover: gen.failover,
          latencyMs: gen.latencyMs,
          excerpt: excerpt(html),
          checks,
        },
        streaming: {
          provider: streamResult.provider,
          model: streamResult.model,
          failover: streamResult.failover,
          latencyMs: streamResult.latencyMs,
          chunkCount: chunks.length,
          excerpt: excerpt(streamed),
          nonEmpty: streamed.trim().length > 0,
        },
        cancellation: {
          aborted: abortController.signal.aborted,
          errorName: cancelErrorName,
          errorCode: cancelErrorCode,
          firstChunkAtMs: firstChunkAt ? firstChunkAt - cancelStartedAt : null,
          postAbortToSettleMs: abortedAt ? settledAt - abortedAt : null,
          chunksAfterAbort,
          settledWithin2s: abortedAt ? settledAt - abortedAt < 2_000 : false,
          sdkUnhandledRejectionNoise: abortNoise.slice(0, 3),
        },
      },
      null,
      2,
    ),
  );
}

async function runFailover(): Promise<void> {
  const startedAt = Date.now();
  try {
    const r = await generateText("Reply with exactly: failover-ok", {
      category: "free",
      task: "chat",
      maxTokens: 32,
      timeoutMs: 45_000,
    });
    console.log(
      JSON.stringify(
        {
          mode: "failover",
          ok: true,
          provider: r.provider,
          model: r.model,
          failover: r.failover,
          latencyMs: Date.now() - startedAt,
          text: excerpt(r.text, 80),
          failedOverFromGemini: r.failover.includes("gemini"),
          usedAnotherProvider: r.provider !== "gemini",
        },
        null,
        2,
      ),
    );
  } catch (err) {
    console.log(
      JSON.stringify(
        {
          mode: "failover",
          ok: false,
          error: excerpt(err instanceof Error ? err.message : String(err), 300),
          latencyMs: Date.now() - startedAt,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  }
}

(MODE === "failover" ? runFailover() : runWebsite()).catch((err) => {
  console.error(
    JSON.stringify({
      mode: MODE,
      ok: false,
      error: excerpt(err instanceof Error ? err.message : String(err), 400),
    }),
  );
  process.exitCode = 1;
});
