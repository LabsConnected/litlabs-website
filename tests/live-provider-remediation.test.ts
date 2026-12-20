// @vitest-environment node
import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Live provider remediation probe (manual — skipped unless explicitly run).
 *
 * Run: RUN_LIVE_PROVIDER_PROBE=1 npx vitest run tests/live-provider-remediation.test.ts
 *
 * Uses the real provider keys from the shell environment and the real
 * @/lib/llm failover code — no mocks. Records actual response text, provider,
 * model, latency, failover order and cooldown snapshot in
 * evidence/provider-remediation-20261220/live-provider-results.json.
 */
describe.skipIf(process.env.RUN_LIVE_PROVIDER_PROBE !== "1")("live provider remediation probe", () => {
  it("collects real provider response, latency and routing evidence", async () => {
    // Use only keys actually present in the shell; drop the placeholder test
    // key that tests/setup.ts installs for normal unit-test runs.
    if (!process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY === "test-openrouter-key") {
      delete process.env.OPENROUTER_API_KEY;
    }
    const llm = await import("@/lib/llm");

    type ProbeResult = {
      name: string;
      ok: boolean;
      provider?: string;
      model?: string;
      latencyMs?: number;
      failover?: string[];
      text?: string;
      error?: string;
      finishedAt: string;
    };
    const results: ProbeResult[] = [];

    const runStream = async (
      name: string,
      prompt: string,
      options: Parameters<typeof llm.streamText>[2],
      systemPrompt?: string,
    ): Promise<ProbeResult> => {
      const t0 = Date.now();
      let text = "";
      try {
        const r = await llm.streamText(prompt, (chunk) => { text += chunk; }, options, systemPrompt);
        const result: ProbeResult = {
          name,
          ok: true,
          provider: r.provider,
          model: r.model,
          latencyMs: r.latencyMs,
          failover: r.failover,
          text: text.trim(),
          finishedAt: new Date().toISOString(),
        };
        results.push(result);
        return result;
      } catch (err) {
        const result: ProbeResult = {
          name,
          ok: false,
          error: err instanceof Error ? err.message.slice(0, 800) : String(err),
          latencyMs: Date.now() - t0,
          finishedAt: new Date().toISOString(),
        };
        results.push(result);
        return result;
      }
    };

    const casualOptions = {
      task: "chat" as const,
      category: "free" as const,
      preferFree: true,
      allowLittPaidProviders: false,
      maxTokens: 256,
      timeoutMs: 12_000,
      providerRetries: 1,
      providerRetryDelayMs: 750,
    };

    // 1. Consecutive casual conversations through the real free-only chain.
    await runStream("casual-1-hey-whats-up", "hey what's up", casualOptions);
    await runStream("casual-2-tell-me-a-joke", "tell me a joke", casualOptions);
    await runStream("casual-3-capital-of-michigan", "what is the capital of Michigan", casualOptions);

    // 2. Oversized builder context: verify the Groq budget trims before send.
    const hugeSystem = "You are LiTT, Larry's AI in LiTTree LabStudios Studio.\n" + "builder context ".repeat(6000);
    const hugePrompt = "earliest history\n" + "x".repeat(30_000) + "\nUser: hello";
    const fitted = llm.fitProviderPrompt("groq", hugePrompt, hugeSystem, 1024);
    const fitReport = {
      name: "budget-fit-report",
      ok: true,
      inputChars: hugePrompt.length + hugeSystem.length,
      fittedChars: fitted.prompt.length + (fitted.systemPrompt?.length ?? 0),
      trimmedChars: fitted.trimmedChars,
      maxRequestTokens: fitted.maxRequestTokens,
      maxTokens: fitted.maxTokens,
      finishedAt: new Date().toISOString(),
    };
    results.push(fitReport);
    await runStream(
      "long-context-trimmed",
      hugePrompt,
      { ...casualOptions, maxTokens: 1024 },
      hugeSystem,
    );

    // 3. Gemini direct — verifies the verified model + endpoint responds live.
    await runStream("gemini-direct", "Say hi in three words.", {
      task: "chat",
      provider: "gemini",
      allowLittPaidProviders: false,
      maxTokens: 64,
      timeoutMs: 15_000,
    });

    // 4. Interruption: abort an in-flight stream and confirm the error is an
    // explicit abort (not a silent success or a failover to another provider).
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new Error("Cancelled by user")), 120);
    const abortT0 = Date.now();
    try {
      let text = "";
      await llm.streamText(
        "Write a 400 word essay about lakes.",
        (chunk) => { text += chunk; },
        { ...casualOptions, maxTokens: 400, signal: ctrl.signal, providerRetries: 0 },
      );
      results.push({
        name: "interruption-abort",
        ok: false,
        error: `stream completed before abort (text chars=${text.length})`,
        latencyMs: Date.now() - abortT0,
        finishedAt: new Date().toISOString(),
      });
    } catch (err) {
      const aborted = err instanceof Error &&
        (err.name === "AbortError" || /cancel|abort/i.test(`${err.name} ${err.message}`));
      results.push({
        name: "interruption-abort",
        ok: aborted,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        latencyMs: Date.now() - abortT0,
        finishedAt: new Date().toISOString(),
      });
    }

    // 5. Recovery check: a normal casual turn after the aborted turn still works.
    await runStream("post-abort-recovery", "can you hear me now", casualOptions);

    const summary = {
      generatedAt: new Date().toISOString(),
      keysConfigured: {
        groq: Boolean(process.env.GROQ_API_KEY),
        gemini: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
        openrouter: Boolean(process.env.OPENROUTER_API_KEY),
        openai: Boolean(process.env.OPENAI_API_KEY),
      },
      providerHealthAfter: llm.getProviderHealthSnapshot(),
      results,
    };
    const outPath = path.join(
      process.cwd(),
      "evidence",
      "provider-remediation-20261220",
      "live-provider-results.json",
    );
    writeFileSync(outPath, JSON.stringify(summary, null, 2));

    // Basic assertions: actual responses came back and no paid provider ran.
    const casual = results.filter((r) => r.name.startsWith("casual-"));
    expect(casual.length).toBe(3);
    expect(casual.every((r) => r.ok && (r.text?.length ?? 0) > 0)).toBe(true);
    expect(casual.every((r) => ["groq", "gemini", "openrouter-free", "ollama"].includes(r.provider ?? ""))).toBe(true);
  }, 210_000);
});
