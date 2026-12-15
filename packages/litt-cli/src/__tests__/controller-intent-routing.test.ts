/**
 * Controller intent routing — proves the TUI cockpit routes
 * "scan and see whats needed" to the MISSION path, not CHAT.
 *
 * The controller's submit() calls classifyIntent(input) at line 913.
 * If intent === "mission", it enters the mission lifecycle:
 *   - store.actions.startMission(input)
 *   - holoState("UNDERSTANDING")
 *   - maxRounds: 10
 *
 * If intent !== "mission", it enters the CHAT path:
 *   - maxRounds: 4
 *   - no mission lifecycle
 *
 * This test proves the routing decision at the classification boundary
 * the controller actually uses.
 */

import { describe, it, expect } from "vitest";
import { classifyIntent } from "../lib/intent.js";
import { isConversationalPrompt, chatSystemPrompt } from "../lib/conversational.js";
import { createRuntimeSession } from "../lib/runtime-session.js";
import { runAgentLoop, ToolRegistry } from "@litt/agent-core";

describe("Controller intent routing — TUI cockpit path", () => {
  it("routes 'scan and see whats needed' to MISSION (not CHAT)", () => {
    // This is the exact input from the observed live failure.
    // The controller calls classifyIntent(input) at line 913 of controller.ts.
    // Before the fix, this returned "chat" → maxRounds: 4 → round exhaustion.
    // After the fix, this returns "mission" → maxRounds: 10 + planning + verification.
    const intent = classifyIntent("scan and see whats needed");
    expect(intent).toBe("mission");
  });

  it("routes 'scan the project' to MISSION", () => {
    expect(classifyIntent("scan the project")).toBe("mission");
  });

  it("routes 'audit the repo' to MISSION", () => {
    expect(classifyIntent("audit the repo")).toBe("mission");
  });

  it("routes 'diagnose this project' to MISSION", () => {
    expect(classifyIntent("diagnose this project")).toBe("mission");
  });

  // Speech-act protections must NOT regress — these are CHAT.
  it("preserves speech-act protection for 'say exactly: scan the project'", () => {
    expect(classifyIntent("say exactly: scan the project")).toBe("chat");
  });

  it("preserves info-act protection for 'explain what scan does'", () => {
    expect(classifyIntent("explain what scan does")).toBe("chat");
  });

  it("preserves speech-act protection for 'repeat: audit the repo'", () => {
    expect(classifyIntent("repeat: audit the repo")).toBe("chat");
  });
});

/**
 * P0 regression — interactive-acceptance report: the exact prompt below
 * ("Write a TypeScript function that validates an email address. Include a
 * code block and a short explanation. Do not execute commands or modify
 * files.") incorrectly entered the full MISSION lifecycle (classifyIntent
 * said "mission" because "write" was an unconditional MISSION_TRIGGERS
 * word), executed a tool, and failed with an empty model response and an
 * oversized mission-failure dialog for an ordinary coding question.
 *
 * This exercises the full chain controller.ts's submit() actually wires
 * together for a CHAT turn — classifyIntent() -> isMission -> the
 * conversationalChat tool-stripping decision -> a REAL ToolRegistry ->
 * runAgentLoop() against the canonical RuntimeSession/store — not just the
 * classifier in isolation. Only the Ink render shell itself is out of
 * scope (not practical to drive headlessly).
 */
describe("Controller interactive path — P0 'write a function' regression", () => {
  const REPORTED_PROMPT =
    "Write a TypeScript function that validates an email address. Include a code block and a short explanation. Do not execute commands or modify files.";

  it("classifies as chat, not mission — mirrors controller.ts's isMission computation", () => {
    const intent = classifyIntent(REPORTED_PROMPT);
    expect(intent).toBe("chat");
    const isMission = intent === "mission"; // controller.ts:2548, opts?.forceMission omitted
    expect(isMission).toBe(false);
  });

  it("conversationalChat is true — controller.ts strips tools and uses the lean chat system prompt", () => {
    const intent = classifyIntent(REPORTED_PROMPT);
    // controller.ts's actual line (post-fix): intent === "chat" || isConversationalPrompt(modelInput)
    const conversationalChat = intent === "chat" || isConversationalPrompt(REPORTED_PROMPT);
    expect(conversationalChat).toBe(true);
    expect(chatSystemPrompt()).toContain("CHAT mode");
  });

  it("runs the real agent loop through the canonical session with ZERO tools and ZERO tool calls — the model answers directly, no mission lifecycle", async () => {
    const intent = classifyIntent(REPORTED_PROMPT);
    const isMission = intent === "mission";
    const conversationalChat = intent === "chat" || isConversationalPrompt(REPORTED_PROMPT);
    expect(isMission).toBe(false);
    expect(conversationalChat).toBe(true);

    // Exactly controller.ts's tool selection: EMPTY_CHAT_TOOL_REGISTRY when
    // conversationalChat, else the full registry.
    const tools = conversationalChat
      ? new ToolRegistry({}, { includeDefaults: false })
      : new ToolRegistry({}, { includeDefaults: true });
    expect(tools.list().length).toBe(0);

    const session = createRuntimeSession({ cwd: process.cwd() });
    const store = session.getStore();
    expect(store.getState().mission).toBeNull();

    const answer =
      "```typescript\nfunction isValidEmail(s: string): boolean {\n  return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(s);\n}\n```\nThis checks for a single @ with non-space local/domain parts and a dot in the domain.";
    const directAnswerModel = {
      stream: async (
        _messages: unknown,
        onEvent: (event: { type: string; text?: string; usage?: { total_tokens: number } }) => void,
      ) => {
        onEvent({ type: "delta", text: answer });
        onEvent({ type: "done", usage: { total_tokens: 80 } });
      },
      activeModel: "mock-model",
    };

    const result = await runAgentLoop(REPORTED_PROMPT, {
      model: directAnswerModel as never,
      tools,
      shell: session.getShell(),
      gateway: session.getGateway(),
      cwd: process.cwd(),
      userId: "test-user",
      mode: "act",
      maxRounds: 4,
      directAnswer: conversationalChat,
      systemPrompt: conversationalChat ? chatSystemPrompt() : undefined,
      projectContext: { name: "test-project", root: process.cwd(), branch: "test" },
      store,
    });

    // The actual answer came back...
    expect(result.content.length).toBeGreaterThan(0);
    expect(result.content).toContain("isValidEmail");
    // ...with zero tool calls and zero file modifications...
    expect(result.toolCalls.length).toBe(0);
    expect(result.termination).toBe("complete");
    // ...and no mission lifecycle was ever started on the canonical store.
    expect(store.getState().mission).toBeNull();
  });
});
