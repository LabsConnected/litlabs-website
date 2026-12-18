// @vitest-environment node
import { describe, it, expect } from "vitest";
import { LOCAL_SMALL_LANE_PROMPT } from "../agent-loop-v2";
import { validateSitePlan } from "../site-compose";
import { findPlaceholderToken } from "../patch-validation";
import { recoverTextToolCalls } from "../tool-call-markup";

/**
 * Live candidate comparison for the local/small lane (2026-12-17, Larry's
 * approved generation-reliability fix).
 *
 * Gated behind LITT_RUN_LIVE_MODEL_COMPARE=1 — it calls the real, already
 * installed Ollama daemon (no downloads) with the REAL LOCAL_SMALL_LANE_PROMPT
 * and three distinct build requests, then grades each response with the
 * same validators the agent loop uses in production (validateSitePlan,
 * findPlaceholderToken, recoverTextToolCalls). This is the evidence base for
 * "model changes are authorized if evidence supports them" — it does not
 * itself switch the candidate; a human reads the printed table and decides.
 *
 * Skipped (not failed) when Ollama is unreachable or the flag is unset, same
 * convention as the CLI's LITT_RUN_LIVE_OLLAMA tests.
 */

const RUN_LIVE = process.env.LITT_RUN_LIVE_MODEL_COMPARE === "1";
const RAW_OLLAMA_HOST =
  process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST || process.env.LITT_OLLAMA_URL || "http://127.0.0.1:11434";
// OLLAMA_HOST is conventionally a bare host:port (no scheme) — fetch needs one.
const OLLAMA_BASE_URL = /^https?:\/\//i.test(RAW_OLLAMA_HOST) ? RAW_OLLAMA_HOST : `http://${RAW_OLLAMA_HOST}`;

// Code-capable installed candidates (2026-12-17 `ollama list`); vision
// models (litt-vision, qwen3-vl) are excluded — wrong task shape.
const DEFAULT_CANDIDATES = [
  "litt-coder:32k",
  "litt-coder:16k",
  "litt-hermes:64k",
  "litt-opencode:8k",
  "litt-builder:8k",
  "litt-hermes-fast:4k",
  "litt-tools:4k",
];
const CANDIDATES = (process.env.LITT_LIVE_MODEL_COMPARE_MODELS ?? DEFAULT_CANDIDATES.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Three distinct build requests (directive: "verify three distinct website
// builds"). Deliberately varied: named business, vague/no business named,
// and a different vertical — the exact shape that has failed live before.
const BUILD_REQUESTS = [
  "Build a website for Riverside Dental, a family dentist office.",
  "Build a modern responsive website.",
  "Build a landing page for a small yoga studio called Still Point Yoga.",
];

const KNOWN_TOOL_IDS = new Set([
  "site.compose",
  "site.patch",
  "files.list",
  "files.read",
  "files.write",
  "files.patch",
  "apply_patch",
  "files.delete",
  "files.rename",
  "files.mkdir",
  "preview.start",
  "preview.status",
]);

interface GradedAttempt {
  model: string;
  request: string;
  latencyMs: number;
  usedSiteCompose: boolean;
  planValid: boolean;
  planErrors: string[];
  leakedPlaceholder: string | null;
  rawPreview: string;
}

async function ollamaReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Matches the agent loop's own default (llm-tool-calling.ts geminiGenerationConfig et al: 0.15). */
const TEMPERATURE = 0.15;
const NUDGE = "Do not answer in prose — emit the tool_call now for the first build step.";

async function chatOnce(
  model: string,
  messages: Array<{ role: string; content: string }>,
): Promise<{ ok: boolean; text: string; status?: number }> {
  const res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      messages,
      options: { num_predict: 4096, temperature: TEMPERATURE },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) return { ok: false, text: "", status: res.status };
  const data = (await res.json()) as { message?: { content?: string } };
  return { ok: true, text: data.message?.content ?? "" };
}

async function callModel(model: string, request: string): Promise<GradedAttempt> {
  const start = Date.now();
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: LOCAL_SMALL_LANE_PROMPT },
    { role: "user", content: request },
  ];
  let reply = await chatOnce(model, messages);
  if (!reply.ok) {
    return {
      model, request, latencyMs: Date.now() - start, usedSiteCompose: false, planValid: false,
      planErrors: [`HTTP ${reply.status}`], leakedPlaceholder: null, rawPreview: "",
    };
  }
  let recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  // One bounded nudge when the first turn is pure prose with no tool call
  // at all — mirrors the real loop's own first-step nudge (agent-loop-v2.ts,
  // requireToolCallOnFirstStep) closely enough for a fair comparison,
  // without reimplementing the full loop here.
  if (recovered.calls.length === 0) {
    messages.push({ role: "assistant", content: reply.text });
    messages.push({ role: "user", content: NUDGE });
    reply = await chatOnce(model, messages);
    if (reply.ok) recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  }
  const latencyMs = Date.now() - start;
  const composeCall = recovered.calls.find((c) => c.toolId === "site.compose");
  const leakedPlaceholder = findPlaceholderToken(reply.text);
  if (!composeCall) {
    return {
      model, request, latencyMs, usedSiteCompose: false, planValid: false,
      planErrors: ["no site.compose call recovered from response"],
      leakedPlaceholder, rawPreview: reply.text.slice(0, 300),
    };
  }
  const plan = composeCall.inputs.plan ?? composeCall.inputs;
  const v = validateSitePlan(plan);
  return {
    model, request, latencyMs, usedSiteCompose: true, planValid: v.ok,
    planErrors: v.ok ? [] : v.errors, leakedPlaceholder, rawPreview: reply.text.slice(0, 300),
  };
}

describe.skipIf(!RUN_LIVE)("local/small lane — live model comparison (2026-12-17)", () => {
  it("grades every installed candidate against three distinct real build requests", async () => {
    if (!(await ollamaReachable())) {
      console.warn(`LIVE MODEL COMPARE BLOCKED: Ollama not reachable at ${OLLAMA_BASE_URL}`);
      return;
    }
    const results: GradedAttempt[] = [];
    for (const model of CANDIDATES) {
      for (const request of BUILD_REQUESTS) {
        try {
          results.push(await callModel(model, request));
        } catch (err) {
          results.push({
            model, request, latencyMs: -1, usedSiteCompose: false, planValid: false,
            planErrors: [err instanceof Error ? err.message : String(err)],
            leakedPlaceholder: null, rawPreview: "",
          });
        }
      }
    }

    // eslint-disable-next-line no-console
    console.log("\n=== local/small lane model comparison ===");
    const byModel = new Map<string, GradedAttempt[]>();
    for (const r of results) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
    for (const [model, attempts] of byModel) {
      const passes = attempts.filter((a) => a.usedSiteCompose && a.planValid && !a.leakedPlaceholder).length;
      const avgLatency = Math.round(attempts.reduce((s, a) => s + Math.max(a.latencyMs, 0), 0) / attempts.length);
      // eslint-disable-next-line no-console
      console.log(`${model}: ${passes}/${attempts.length} clean builds, avg ${avgLatency}ms`);
      for (const a of attempts) {
        // eslint-disable-next-line no-console
        console.log(
          `  [${a.model}] "${a.request.slice(0, 40)}..." -> compose=${a.usedSiteCompose} valid=${a.planValid}` +
            `${a.leakedPlaceholder ? ` LEAK=${a.leakedPlaceholder}` : ""}` +
            `${a.planErrors.length ? ` errors=${a.planErrors.join("; ").slice(0, 120)}` : ""} (${a.latencyMs}ms)`,
        );
      }
    }
    expect(results.length).toBe(CANDIDATES.length * BUILD_REQUESTS.length);
  }, 20 * 60 * 1000);
});
