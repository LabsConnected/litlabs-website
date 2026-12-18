// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { LOCAL_SMALL_LANE_PROMPT } from "../agent-loop-v2";
import { validateApplyPatchInputs } from "../patch-validation";
import { recoverTextToolCalls } from "../tool-call-markup";
import type { WorkspaceTransport } from "../workspace-transport";

/**
 * Live candidate comparison for the local/small lane's EDIT path
 * (2026-12-17, Larry's approved follow-up): litt-coder:32k is kept as
 * the proven BUILD model — this is evidence for whether a DIFFERENT
 * already-installed model is more reliable specifically at editing an
 * existing page (patch accuracy: does the search string actually match
 * the file; self-correction: does a bounced first attempt recover on
 * the SAME corrective feedback the real loop gives).
 *
 * Gated behind LITT_RUN_LIVE_EDIT_MODEL_COMPARE=1 — calls the real,
 * already-installed Ollama daemon (no downloads). Does not itself wire
 * a model choice; a human (or a follow-up change citing this evidence)
 * decides from the printed table.
 */

const RUN_LIVE = process.env.LITT_RUN_LIVE_EDIT_MODEL_COMPARE === "1";
const RAW_OLLAMA_HOST =
  process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST || process.env.LITT_OLLAMA_URL || "http://127.0.0.1:11434";
const OLLAMA_BASE_URL = /^https?:\/\//i.test(RAW_OLLAMA_HOST) ? RAW_OLLAMA_HOST : `http://${RAW_OLLAMA_HOST}`;

const DEFAULT_CANDIDATES = [
  "litt-coder:32k",
  "litt-coder:16k",
  "litt-hermes:64k",
  "litt-opencode:8k",
  "litt-builder:8k",
  "litt-hermes-fast:4k",
  "litt-tools:4k",
];
const CANDIDATES = (process.env.LITT_LIVE_EDIT_MODEL_COMPARE_MODELS ?? DEFAULT_CANDIDATES.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// A realistic site.compose-shaped existing page — close to what the real
// build phase produces, so a search string has real prose to match.
const EXISTING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Riverside Dental</title>
<style>:root{--bg:#0b1220;--accent:#2563eb;}</style>
</head>
<body>
<header><h1>Riverside Dental</h1><p>Gentle, modern dental care for the whole family</p></header>
<nav><a href="#services">Services</a><a href="#about">About</a><a href="#contact">Contact</a></nav>
<main>
<section id="hero"><h2>Your Smile, Our Priority</h2><p>Book your visit today.</p></section>
<section id="services"><h2>Our Services</h2><ul><li>Cleanings</li><li>Whitening</li></ul></section>
<section id="about"><h2>About Us</h2><p>Serving the community since 2010.</p></section>
</main>
<footer><p>&copy; 2026 Riverside Dental. All rights reserved.</p></footer>
</body>
</html>`;

// Six distinct, realistic edit requests — different target text, so a
// generic/hallucinated search string cannot accidentally match all of
// them. Widened from 3 to 6 (2026-12-17) after a 3-sample round showed
// high run-to-run variance per model — a bigger sample is needed before
// any model choice is justified by this evidence.
const EDIT_REQUESTS = [
  'Change the main heading to "LiTT STUDIO VERIFIED" and update the theme to purple.',
  "Update the footer copyright year to 2027.",
  'Change the hero subheading to "Book your visit today." to "Call us at (555) 123-4567."',
  "Add a new navigation link for Contact pointing to #contact.",
  'Change the services list to include "Root canals" as an additional item.',
  'Change the hero heading "Your Smile, Our Priority" to "Healthy Smiles, Happy Family."',
];

const KNOWN_TOOL_IDS = new Set([
  "site.compose", "site.patch", "files.list", "files.read", "files.write",
  "files.patch", "apply_patch", "files.delete", "files.rename", "files.mkdir",
  "preview.start", "preview.status",
]);

const TEMPERATURE = 0.15;

function fakeTransport(): WorkspaceTransport {
  return {
    workspaceId: "ws-edit-bench",
    readFile: vi.fn(async () => ({ content: EXISTING_PAGE, size: EXISTING_PAGE.length })),
  } as unknown as WorkspaceTransport;
}

interface GradedAttempt {
  model: string;
  request: string;
  attempts: number; // 1 = correct on first try, 2 = self-corrected, 0 = failed both
  toolUsed: string | null;
  lastError: string | null;
  latencyMs: number;
}

async function ollamaReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function chatOnce(model: string, messages: Array<{ role: string; content: string }>) {
  const res = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model, stream: false, messages,
      options: { num_predict: 4096, temperature: TEMPERATURE },
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) return { ok: false as const, text: "" };
  const data = (await res.json()) as { message?: { content?: string } };
  return { ok: true as const, text: data.message?.content ?? "" };
}

/** Grades one recovered call: null = valid edit, else the problem. */
async function gradeEditCall(
  call: { toolId: string; inputs: Record<string, unknown> },
): Promise<string | null> {
  if (call.toolId === "apply_patch") {
    return validateApplyPatchInputs(
      { path: typeof call.inputs.path === "string" ? call.inputs.path : "index.html", patches: call.inputs.patches as never },
      fakeTransport(),
    );
  }
  if (call.toolId === "site.patch") {
    const section = call.inputs.section;
    if (typeof section !== "string" || !section.trim()) return "site.patch missing section";
    const hasContentField = Object.keys(call.inputs).some((k) => k !== "section" && k !== "path" && k !== "projectId");
    return hasContentField ? null : "site.patch has no content field beyond section";
  }
  return `used ${call.toolId}, not an edit tool (apply_patch/site.patch)`;
}

async function runEditAttempt(model: string, request: string): Promise<GradedAttempt> {
  const start = Date.now();
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: LOCAL_SMALL_LANE_PROMPT },
    { role: "user", content: "Build a modern responsive website for Riverside Dental, a family dentist office." },
    { role: "assistant", content: "Built the site with site.compose. The page is live in preview." },
    { role: "user", content: request },
  ];
  let reply = await chatOnce(model, messages);
  if (!reply.ok) return { model, request, attempts: 0, toolUsed: null, lastError: "HTTP error", latencyMs: Date.now() - start };

  let recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  let call = recovered.calls[0];
  let error = call ? await gradeEditCall(call) : "no tool call recovered";

  if (!error) {
    return { model, request, attempts: 1, toolUsed: call.toolId, lastError: null, latencyMs: Date.now() - start };
  }

  // Self-correction round: same feedback shape the real loop gives
  // (buildPatchRecoveryMessage/buildFilesWriteRecoveryMessage) — the
  // rejection plus the exact current file content.
  messages.push({ role: "assistant", content: reply.text });
  messages.push({
    role: "user",
    content:
      `${error}\n\nSAFE EDIT RECOVERY: re-read CURRENT FILE CONTENT below and emit apply_patch with a ` +
      `search string copied EXACTLY from it, or site.patch for a whole-section change.\n\n` +
      `CURRENT FILE CONTENT (index.html):\n${EXISTING_PAGE}`,
  });
  reply = await chatOnce(model, messages);
  if (!reply.ok) return { model, request, attempts: 0, toolUsed: null, lastError: error, latencyMs: Date.now() - start };

  recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  call = recovered.calls[0];
  const secondError = call ? await gradeEditCall(call) : "no tool call recovered on retry";
  const latencyMs = Date.now() - start;
  return secondError
    ? { model, request, attempts: 0, toolUsed: call?.toolId ?? null, lastError: secondError, latencyMs }
    : { model, request, attempts: 2, toolUsed: call.toolId, lastError: null, latencyMs };
}

// ─── CREATE (build) comparison ─────────────────────────────────────
// Added 2026-12-17 (isolated-worktree qualification follow-up): the
// edit-only harness above answers "which model edits best" but not
// "which model reliably starts a build at all" — live acceptance runs
// this same session showed litt-coder:32k itself sometimes answering a
// build request in prose with zero tool calls, or emitting a
// site.compose plan that the header/top-bar quality gate correctly
// rejected. Same no-download, real-Ollama-daemon evidence gathering;
// grades structural validity only (does the model even attempt a real
// plan), not the full quality-gate pipeline (rendered-layout.ts), which
// needs a live server and is deliberately out of scope for a model
// comparison that must stay fast enough to run across several models.
const BUILD_REQUEST = "Build a modern responsive website for Riverside Dental, a family dentist office.";

/** Grades a build attempt's tool call: null = a real create attempt. */
function gradeBuildCall(call: { toolId: string; inputs: Record<string, unknown> } | undefined): string | null {
  if (!call) return "no tool call recovered";
  if (call.toolId === "site.compose") {
    const title = call.inputs.title;
    const sections = call.inputs.sections;
    if (typeof title !== "string" || !title.trim()) return "site.compose missing title";
    if (!Array.isArray(sections) || sections.length === 0) return "site.compose has no sections";
    return null;
  }
  if (call.toolId === "files.write") {
    const content = call.inputs.content;
    if (typeof content !== "string" || content.length < 200) return "files.write content too short to be a real page";
    if (!/<html[\s>]/i.test(content) || !/<body[\s>]/i.test(content)) return "files.write content has no html/body structure";
    return null;
  }
  return `used ${call.toolId}, not a create tool (site.compose/files.write)`;
}

async function runBuildAttempt(model: string): Promise<GradedAttempt> {
  const start = Date.now();
  const messages: Array<{ role: string; content: string }> = [
    { role: "system", content: LOCAL_SMALL_LANE_PROMPT },
    { role: "user", content: BUILD_REQUEST },
  ];
  let reply = await chatOnce(model, messages);
  if (!reply.ok) return { model, request: BUILD_REQUEST, attempts: 0, toolUsed: null, lastError: "HTTP error", latencyMs: Date.now() - start };

  let recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  let call = recovered.calls[0];
  let error = gradeBuildCall(call);
  if (!error) return { model, request: BUILD_REQUEST, attempts: 1, toolUsed: call!.toolId, lastError: null, latencyMs: Date.now() - start };

  // Bounded self-correction round — parity with the real loop's own
  // bounded retry (packRepairAttempts, capped at 3 in production) and
  // with runEditAttempt's identical 2-attempt convention above. A
  // single-shot grade (no retry at all) understates every model
  // relative to how the real system actually runs it.
  messages.push({ role: "assistant", content: reply.text });
  messages.push({
    role: "user",
    content: call
      ? `${error} Re-emit the SAME site.compose plan now with the correction applied. Do not research further and do not switch tools.`
      : "You answered in prose with no tool call. Emit exactly one ```tool_call``` fenced block now — {\"name\":\"site.compose\",\"arguments\":{...}} — no prose, nothing else.",
  });
  reply = await chatOnce(model, messages);
  if (!reply.ok) return { model, request: BUILD_REQUEST, attempts: 0, toolUsed: null, lastError: error, latencyMs: Date.now() - start };

  recovered = recoverTextToolCalls(reply.text, KNOWN_TOOL_IDS);
  call = recovered.calls[0];
  error = gradeBuildCall(call);
  const latencyMs = Date.now() - start;
  return error
    ? { model, request: BUILD_REQUEST, attempts: 0, toolUsed: call?.toolId ?? null, lastError: error, latencyMs }
    : { model, request: BUILD_REQUEST, attempts: 2, toolUsed: call!.toolId, lastError: null, latencyMs };
}

const BUILD_REPEATS = Number(process.env.LITT_LIVE_BUILD_MODEL_COMPARE_REPEATS ?? 5);

describe.skipIf(!RUN_LIVE)("local/small lane — live EDIT model comparison (2026-12-17)", () => {
  it("grades every installed candidate's CREATE (build) reliability", async () => {
    if (!(await ollamaReachable())) {
      console.warn(`LIVE BUILD MODEL COMPARE BLOCKED: Ollama not reachable at ${OLLAMA_BASE_URL}`);
      return;
    }
    const results: GradedAttempt[] = [];
    for (const model of CANDIDATES) {
      for (let i = 0; i < BUILD_REPEATS; i++) {
        try {
          results.push(await runBuildAttempt(model));
        } catch (err) {
          results.push({ model, request: BUILD_REQUEST, attempts: 0, toolUsed: null, lastError: err instanceof Error ? err.message : String(err), latencyMs: -1 });
        }
      }
    }

    console.log("\n=== local/small lane CREATE (build) model comparison ===");
    const byModel = new Map<string, GradedAttempt[]>();
    for (const r of results) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
    for (const [model, attempts] of byModel) {
      const immediate = attempts.filter((a) => a.attempts === 1).length;
      const selfCorrected = attempts.filter((a) => a.attempts === 2).length;
      const failed = attempts.filter((a) => a.attempts === 0).length;
      const avgLatency = Math.round(attempts.reduce((s, a) => s + Math.max(a.latencyMs, 0), 0) / attempts.length);
      console.log(
        `${model}: ${immediate} immediate, ${selfCorrected} self-corrected, ${failed} failed (of ${attempts.length}), avg ${avgLatency}ms`,
      );
      for (const a of attempts) {
        console.log(
          `  [${a.model}] attempt -> attempts=${a.attempts} tool=${a.toolUsed ?? "none"}` +
            `${a.lastError ? ` error=${a.lastError.slice(0, 120)}` : ""} (${a.latencyMs}ms)`,
        );
      }
    }
    expect(results.length).toBe(CANDIDATES.length * BUILD_REPEATS);
  }, 25 * 60 * 1000);

  it("grades every installed candidate's editing, patch accuracy and self-correction", async () => {
    if (!(await ollamaReachable())) {
      console.warn(`LIVE EDIT MODEL COMPARE BLOCKED: Ollama not reachable at ${OLLAMA_BASE_URL}`);
      return;
    }
    const results: GradedAttempt[] = [];
    for (const model of CANDIDATES) {
      for (const request of EDIT_REQUESTS) {
        try {
          results.push(await runEditAttempt(model, request));
        } catch (err) {
          results.push({ model, request, attempts: 0, toolUsed: null, lastError: err instanceof Error ? err.message : String(err), latencyMs: -1 });
        }
      }
    }

    console.log("\n=== local/small lane EDIT model comparison ===");
    const byModel = new Map<string, GradedAttempt[]>();
    for (const r of results) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
    for (const [model, attempts] of byModel) {
      const immediate = attempts.filter((a) => a.attempts === 1).length;
      const selfCorrected = attempts.filter((a) => a.attempts === 2).length;
      const failed = attempts.filter((a) => a.attempts === 0).length;
      const avgLatency = Math.round(attempts.reduce((s, a) => s + Math.max(a.latencyMs, 0), 0) / attempts.length);
      console.log(
        `${model}: ${immediate} immediate, ${selfCorrected} self-corrected, ${failed} failed (of ${attempts.length}), avg ${avgLatency}ms`,
      );
      for (const a of attempts) {
        console.log(
          `  [${a.model}] "${a.request.slice(0, 40)}..." -> attempts=${a.attempts} tool=${a.toolUsed ?? "none"}` +
            `${a.lastError ? ` error=${a.lastError.slice(0, 100)}` : ""} (${a.latencyMs}ms)`,
        );
      }
    }
    expect(results.length).toBe(CANDIDATES.length * EDIT_REQUESTS.length);
  }, 25 * 60 * 1000);
});
