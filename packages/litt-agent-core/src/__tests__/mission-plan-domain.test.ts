/**
 * P0 — DOMAIN ENFORCEMENT in mission planning.
 *
 * The planning prompt asks the model to plan only for the goal's domain,
 * but weak models copy the repository template ("Typecheck", "Run tests",
 * "Production build") into PC/system goals. Those steps can never earn
 * evidence (a system mission runs no repository checks), so the mission is
 * guaranteed to fail verification even when every achievable step passed.
 *
 * enforcePlanDomain() is the deterministic safety net applied to MODEL
 * plans before they are persisted.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyGoalDomain,
  enforcePlanDomain,
  fallbackPlan,
  planMission,
} from "../mission-planner.js";
import { RuntimeStore } from "../state.js";
import type { ModelProvider, ModelStreamEvent } from "../types.js";

function scriptedModel(responses: string[]): ModelProvider {
  let i = 0;
  return {
    async stream(_messages: unknown, onEvent: (e: ModelStreamEvent) => void) {
      const text = responses[Math.min(i++, responses.length - 1)] ?? "";
      if (onEvent) onEvent({ type: "delta", text } as ModelStreamEvent);
      return { content: text, model: "scripted", usage: { total_tokens: 1 } } as never;
    },
  } as unknown as ModelProvider;
}

const REPO_TEMPLATE = JSON.stringify([
  { title: "Inspect repository baseline", requiredEvidence: ["repository_status"] },
  { title: "Typecheck", requiredEvidence: ["typecheck_result"] },
  { title: "Run tests", requiredEvidence: ["test_result"] },
  { title: "Production build", requiredEvidence: ["build_result"] },
  { title: "Apply approved repairs", scope: "repair" },
  { title: "Verify production readiness" },
]);

test("enforcePlanDomain: system goals never keep repository steps", () => {
  const steps = enforcePlanDomain(
    [
      { title: "Inspect CPU and memory usage" },
      { title: "Typecheck" },
      { title: "Run tests" },
      { title: "Production build" },
      { title: "Diagnose slowdown causes", requiredEvidence: [] },
      { title: "Report findings" },
    ],
    "system",
  );
  assert.deepEqual(
    steps.map((s) => s.title),
    ["Inspect CPU and memory usage", "Diagnose slowdown causes", "Report findings"],
  );
});

test("enforcePlanDomain: system goals also drop check-evidence steps regardless of title", () => {
  const steps = enforcePlanDomain(
    [{ title: "Health check", requiredEvidence: ["test_result"] }, { title: "Report" }],
    "system",
  );
  assert.deepEqual(steps.map((s) => s.title), ["Report"]);
});

test("enforcePlanDomain: info goals drop repo health and mutation steps", () => {
  const steps = enforcePlanDomain(
    [
      { title: "Research the topic" },
      { title: "Typecheck" },
      { title: "Apply approved repairs", scope: "repair" },
      { title: "Summarize findings" },
    ],
    "info",
  );
  assert.deepEqual(steps.map((s) => s.title), ["Research the topic", "Summarize findings"]);
});

test("enforcePlanDomain: repo goals drop pure machine-inspection steps", () => {
  const steps = enforcePlanDomain(
    [
      { title: "Inspect repository baseline" },
      { title: "Run tests" },
      { title: "Check CPU and memory usage" },
      { title: "Report findings" },
    ],
    "repo",
  );
  assert.deepEqual(
    steps.map((s) => s.title),
    ["Inspect repository baseline", "Run tests", "Report findings"],
  );
});

test("enforcePlanDomain: unknown domain is left untouched (caller fails closed)", () => {
  const input = [{ title: "Do the thing" }];
  assert.deepEqual(enforcePlanDomain(input, "unknown"), input);
});

test("domain classification agrees with the enforced plan for a diagnostic goal", async () => {
  assert.equal(classifyGoalDomain("Why is my PC slow?"), "system");
  const store = new RuntimeStore({});
  await store.createMission({ goal: "Why is my PC slow?", mode: "act", projectRoot: "/tmp/x" });

  // The model returns the repository template for a PC goal — the exact
  // cross-domain plan this fix exists to prevent.
  const result = await planMission({
    model: scriptedModel([REPO_TEMPLATE]),
    store,
    goal: "Why is my PC slow?",
    checksRequired: true,
    mutationRequested: true,
  });

  assert.equal(result.plan.domain, "system");
  const titles = result.steps.map((s) => s.title);
  assert.ok(!titles.some((t) => /typecheck|tests?|build|repository/i.test(t)), `unexpected repo steps: ${titles}`);
  // Model steps that survived enforcement are system-safe; nothing mutating.
  assert.ok(result.steps.length > 0);

  const meta = (result.mission.metadata as { plan?: { domain?: string; domainFilteredSteps?: number } }).plan;
  assert.equal(meta?.domain, "system");
  assert.ok((meta?.domainFilteredSteps ?? 0) >= 4);
});

test("a fully cross-domain model plan falls back to the domain-safe plan", async () => {
  const store = new RuntimeStore({});
  await store.createMission({ goal: "diagnose my laptop performance", mode: "act", projectRoot: "/tmp/x" });

  const result = await planMission({
    model: scriptedModel([
      JSON.stringify([
        { title: "Typecheck", requiredEvidence: ["typecheck_result"] },
        { title: "Run tests", requiredEvidence: ["test_result"] },
        { title: "Production build", requiredEvidence: ["build_result"] },
      ]),
    ]),
    store,
    goal: "diagnose my laptop performance",
  });

  assert.equal(result.plan.source, "fallback");
  assert.equal(result.plan.domain, "system");
  const titles = result.steps.map((s) => s.title);
  assert.ok(!titles.some((t) => /typecheck|tests?|build/i.test(t)), `unexpected repo steps: ${titles}`);
});

test("fallback plans remain domain-consistent", () => {
  const system = fallbackPlan("my computer is slow", "act");
  assert.ok(system.length > 0);
  assert.ok(!system.some((s) => /typecheck|tests?|build/i.test(s.title)));
});
