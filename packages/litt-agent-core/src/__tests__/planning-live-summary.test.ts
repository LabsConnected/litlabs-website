/**
 * P1 — LIVE PLANNING SUMMARIES.
 *
 * The cockpit used to learn the plan only after every step was persisted.
 * planMission now calls onPlanStep per step, in order, so the operator sees
 * the plan forming while it is being made.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { planMission } from "../mission-planner.js";
import { RuntimeStore } from "../state.js";
import type { ModelProvider, ModelStreamEvent } from "../types.js";

function scriptedModel(text: string): ModelProvider {
  return {
    async stream(_messages: unknown, onEvent: (e: ModelStreamEvent) => void) {
      if (onEvent) onEvent({ type: "delta", text } as ModelStreamEvent);
      return { content: text, model: "scripted", usage: { total_tokens: 1 } } as never;
    },
  } as unknown as ModelProvider;
}

const PLAN = JSON.stringify([
  { title: "Inspect repository baseline" },
  { title: "Investigate" },
  { title: "Report findings" },
]);

test("onPlanStep fires once per persisted step, in order, with the total", async () => {
  const store = new RuntimeStore({});
  await store.createMission({ goal: "inspect the repo", mode: "act", projectRoot: "/tmp/x" });

  const seen: Array<{ title: string; index: number; total: number }> = [];
  const result = await planMission({
    model: scriptedModel(PLAN),
    store,
    goal: "inspect the repo",
    checksRequired: false,
    mutationRequested: false,
    onPlanStep: (step, index, total) => seen.push({ title: step.title, index, total }),
  });

  assert.equal(seen.length, result.steps.length);
  assert.deepEqual(seen.map((s) => s.index), [0, 1, 2]);
  assert.ok(seen.every((s) => s.total === 3));
  assert.deepEqual(seen.map((s) => s.title), result.steps.map((s) => s.title));
});

test("a throwing onPlanStep listener never interrupts planning", async () => {
  const store = new RuntimeStore({});
  await store.createMission({ goal: "inspect the repo", mode: "act", projectRoot: "/tmp/x" });

  const result = await planMission({
    model: scriptedModel(PLAN),
    store,
    goal: "inspect the repo",
    checksRequired: false,
    mutationRequested: false,
    onPlanStep: () => {
      throw new Error("listener exploded");
    },
  });

  assert.equal(result.steps.length, 3);
});
