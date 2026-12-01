import { beforeEach, describe, expect, it } from "vitest";
import {
  activityPhaseForTool,
  feedSSEEventToExecutionStore,
  mapPhase,
  useExecutionStore,
} from "./useExecutionStore";
import { phaseHeadline } from "../components/StudioTranscript";

/**
 * Activity-label regression tests (2026-12-01): the turn card showed
 * "Building" for EVERY turn — including a pure web-search question —
 * because a model step (call_llm) mapped to "editing" from step 2 on
 * and tool_execution events never set the phase. The label is now
 * runtime-driven: the tool actually executing names the activity,
 * and "Building" appears only for real construction.
 */

describe("mapPhase — a model step is thinking, never building", () => {
  it("call_llm maps to planning at every step", () => {
    expect(mapPhase("call_llm", 1)).toBe("planning");
    expect(mapPhase("call_llm", 2)).toBe("planning");
    expect(mapPhase("call_llm", 25)).toBe("planning");
  });

  it("execute still maps to editing, and answering/reading pass through", () => {
    expect(mapPhase("execute", 3)).toBe("editing");
    expect(mapPhase("answering", 4)).toBe("answering");
    expect(mapPhase("reading", 2)).toBe("reading");
  });

  it("an unknown phase defaults to planning, not editing", () => {
    expect(mapPhase("some_future_phase", 1)).toBe("planning");
  });
});

describe("activityPhaseForTool — the executing tool names the activity", () => {
  it("research tools map to Searching / Reading sources", () => {
    expect(activityPhaseForTool("web.search")).toBe("researching");
    expect(activityPhaseForTool("web.fetch")).toBe("reading");
  });

  it("only construction tools map to editing", () => {
    expect(activityPhaseForTool("files.write")).toBe("editing");
    expect(activityPhaseForTool("files.patch")).toBe("editing");
    expect(activityPhaseForTool("files.read")).toBe("inspecting");
    expect(activityPhaseForTool("files.list")).toBe("inspecting");
  });

  it("station tools map to their own activities", () => {
    expect(activityPhaseForTool("project.deploy")).toBe("deploying");
    expect(activityPhaseForTool("build.run")).toBe("testing");
    expect(activityPhaseForTool("terminal.execute")).toBe("running");
    expect(activityPhaseForTool("browser.open")).toBe("browsing");
    expect(activityPhaseForTool("image.generate")).toBe("creating");
  });

  it("an unmapped tool leaves the phase alone (null), never guesses Building", () => {
    expect(activityPhaseForTool("some.unknown_tool")).toBeNull();
    expect(activityPhaseForTool("")).toBeNull();
  });
});

describe("live turn labels — search turn vs build turn", () => {
  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  it("a search turn reads Thinking → Searching → Reading sources → Answering, never Building", () => {
    feedSSEEventToExecutionStore({ type: "phase", phase: "call_llm", step: 1 });
    expect(useExecutionStore.getState().phase).toBe("planning");
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Thinking");

    feedSSEEventToExecutionStore({ type: "phase", phase: "call_llm", step: 2 });
    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "web.search" });
    expect(useExecutionStore.getState().phase).toBe("researching");
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Searching");

    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "web.fetch" });
    expect(useExecutionStore.getState().phase).toBe("reading");
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Reading sources");

    feedSSEEventToExecutionStore({ type: "phase", phase: "answering", step: 3 });
    expect(useExecutionStore.getState().phase).toBe("answering");
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Answering");
  });

  it("a build turn shows Building only while a construction tool executes", () => {
    feedSSEEventToExecutionStore({ type: "phase", phase: "call_llm", step: 2 });
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Thinking");

    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "files.write" });
    expect(useExecutionStore.getState().phase).toBe("editing");
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Building");

    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "build.run" });
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Testing");

    feedSSEEventToExecutionStore({ type: "tool_execution", toolId: "project.deploy" });
    expect(phaseHeadline(useExecutionStore.getState().phase)).toBe("Publishing");
  });
});

describe("route_plan events — exclusions land in full, never truncated", () => {
  beforeEach(() => {
    useExecutionStore.getState().reset();
  });

  it("records every excluded provider with its complete reason", () => {
    feedSSEEventToExecutionStore({
      type: "route_plan",
      routes: [{ provider: "gemini", models: ["gemini-flash-latest"] }],
      excluded: [
        { provider: "openrouter", reason: "health_cooldown:rate_limited" },
        { provider: "mistral", reason: "credential_missing" },
        { provider: "cloudflare", reason: "credential_missing" },
      ],
    });

    const events = useExecutionStore.getState().events;
    const routing = events.find((e) => e.type === "model_routing");
    expect(routing).toBeDefined();
    expect(routing?.summary).toContain("openrouter (health_cooldown:rate_limited)");
    expect(routing?.summary).toContain("mistral (credential_missing)");
    // The production failure mode: the text died mid-word at
    // "cloudflare(credent…" — the full reason must be present.
    expect(routing?.summary).toContain("cloudflare (credential_missing)");
    expect(routing?.summary).not.toContain("credent…");
  });

  it("a route plan with no exclusions adds no noise event", () => {
    feedSSEEventToExecutionStore({
      type: "route_plan",
      routes: [{ provider: "gemini", models: ["gemini-flash-latest"] }],
      excluded: [],
    });
    expect(useExecutionStore.getState().events).toHaveLength(0);
  });
});
