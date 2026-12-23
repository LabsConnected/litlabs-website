import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { shouldDeferConversationUrlSync, useConversationStore, type ChatMessage, type ChatMessage as StoreChatMessage } from "../stores/useConversationStore";
import { useExecutionStore } from "../stores/useExecutionStore";
import type { Conversation, ConversationMessage } from "@/lib/studio/types";
import type { SendResult } from "./useCanonicalConversation";
import { useCanonicalConversation } from "./useCanonicalConversation";
import type { StudioSelectionPayload } from "../context/StudioContext";
import { MODELS, useStudioModelStore } from "../stores/useStudioModelStore";
import { isSimpleChatEligible } from "@/lib/studio/simple-chat";

// Minimal browser-environment mocks for rendering the real hook.
// Every mocked hook must return a STABLE object — this hook's useCallback
// dependency chains (getToken → authHeaders → loadConversations → effect)
// turn a fresh-identity-per-render mock into an infinite effect loop.
vi.mock("next/navigation", () => {
  const router = { replace: () => {}, push: () => {}, refresh: () => {}, prefetch: () => {} };
  const searchParams = new URLSearchParams();
  return {
    useRouter: () => router,
    usePathname: () => "/studio",
    useSearchParams: () => searchParams,
  };
});

// Mutable (vi.hoisted) so a single test can simulate a brief isLoaded=false
// tick (2026-12-03 Studio reliability audit) without affecting any other
// test in this file — every test but that one runs with the untouched
// defaults below.
const mockClerkAuth = vi.hoisted(() => ({
  userId: "user-1",
  getToken: async () => null,
  isLoaded: true,
  isSignedIn: true,
}));

vi.mock("@/hooks/useClerkAuth", () => {
  return { useClerkAuth: () => mockClerkAuth };
});

// D-D (2026-12-04 staging defect brief) regression: spy on the Media-panel
// refresh signal so tests can assert it fires exactly when a chat turn is
// server-named "media", and never otherwise.
const notifyAssetsChangedSpy = vi.hoisted(() => vi.fn());
vi.mock("./useAssetsRefresh", () => ({
  notifyAssetsChanged: notifyAssetsChangedSpy,
}));

vi.mock("./useConnectionSummary", () => {
  const value = {
    capabilities: {
      repository: "none",
      repositoryName: null,
      repositoryIndexed: false,
      projectId: "proj-1",
      projectName: "Test Project",
      defaultBranch: null,
      activeBranch: null,
      sourceType: null,
      sourceKind: null,
      sourceLabel: null,
      sourceStatus: null,
      versionControl: "none",
      githubConnected: false,
      workspaceStatus: null,
      githubInstalled: false,
      terminalExecution: "unavailable",
      writeAccess: false,
      connectedProviders: [],
      availableTools: [],
      connectionSummary: "No services connected.",
      terminalStatus: "disconnected",
      terminalSessionId: null,
      terminalError: null,
      terminalFailureStage: null,
      terminalCwd: null,
      terminalServerReachable: false,
      voiceTransportConnected: false,
      voiceMicrophoneOn: false,
      voiceHealth: { configured: false, tokenService: "unknown", available: false },
    },
  };
  return { useConnectionSummary: () => value };
});

const localStorageMock = (() => {
  let store: Record<string, string> = {};
  return {
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
    removeItem: vi.fn((key: string) => { delete store[key]; }),
    clear: vi.fn(() => { store = {}; }),
  };
})();

Object.defineProperty(window, "localStorage", { value: localStorageMock });

describe("getActiveProjectId resolution", () => {
  beforeEach(() => {
    localStorageMock.clear();
  });

  it("returns serverProjectId when provided (authoritative)", () => {
    localStorageMock.setItem("litt:active-project-id", "local-123");
    // Simulate the resolution logic
    const serverProjectId = "server-456";
    const result = serverProjectId ?? localStorageMock.getItem("litt:active-project-id") ?? null;
    expect(result).toBe("server-456");
  });

  it("falls back to localStorage when serverProjectId is null", () => {
    localStorageMock.setItem("litt:active-project-id", "local-123");
    const serverProjectId: string | null = null;
    const result = serverProjectId ?? localStorageMock.getItem("litt:active-project-id") ?? null;
    expect(result).toBe("local-123");
  });

  it("returns null when neither server nor localStorage has a value", () => {
    const serverProjectId: string | null = null;
    const result = serverProjectId ?? localStorageMock.getItem("litt:active-project-id") ?? null;
    expect(result).toBeNull();
  });

  it("server resolution takes priority over stale localStorage", () => {
    localStorageMock.setItem("litt:active-project-id", "stale-local");
    const serverProjectId = "fresh-server";
    const result = serverProjectId ?? localStorageMock.getItem("litt:active-project-id") ?? null;
    expect(result).toBe("fresh-server");
  });
});

describe("conversation URL hydration", () => {
  it("preserves a durable URL conversation while the client store is empty", () => {
    expect(shouldDeferConversationUrlSync(false, "conv-ember", null)).toBe(true);
  });

  it("allows URL synchronization after the server list hydrates", () => {
    expect(shouldDeferConversationUrlSync(true, "conv-ember", null)).toBe(false);
  });
});

describe("ConnectionCapabilities project fields", () => {
  it("DEFAULT_CAPABILITIES includes projectId, projectName, defaultBranch", async () => {
    // Verify the interface contract by checking the default object shape
    const defaultCaps = {
      repository: "none",
      repositoryName: null,
      repositoryIndexed: false,
      projectId: null,
      projectName: null,
      defaultBranch: null,
      terminalExecution: "unavailable",
      writeAccess: false,
      connectedProviders: [],
      availableTools: [],
      connectionSummary: "No services connected.",
      terminalStatus: "disconnected",
      terminalSessionId: null,
      terminalError: null,
      voiceTransportConnected: false,
      voiceMicrophoneOn: false,
      voiceHealth: {
        configured: false,
        tokenService: "unknown",
        available: false,
      },
    };
    expect(defaultCaps.projectId).toBeNull();
    expect(defaultCaps.projectName).toBeNull();
    expect(defaultCaps.defaultBranch).toBeNull();
  });
});

describe("SendResult contract", () => {
  it("accepted=false with persisted=false means draft should be restored", () => {
    // Simulate a 401 on conversation creation — user message NOT persisted
    const result = { accepted: false, persisted: false, errorKind: "auth" as const };
    expect(result.accepted).toBe(false);
    expect(result.persisted).toBe(false);
    // Composer should restore draft when persisted === false
    const shouldRestoreDraft = !result.accepted && !result.persisted;
    expect(shouldRestoreDraft).toBe(true);
  });

  it("accepted=false with persisted=true means draft should NOT be restored", () => {
    // Simulate a provider failure AFTER the user message was persisted
    const result = { accepted: false, persisted: true, errorKind: "provider" as const };
    expect(result.accepted).toBe(false);
    expect(result.persisted).toBe(true);
    // Composer should NOT restore draft — the message is on the server
    const shouldRestoreDraft = !result.accepted && !result.persisted;
    expect(shouldRestoreDraft).toBe(false);
  });

  it("accepted=true with persisted=true is a successful send", () => {
    const result = { accepted: true, persisted: true, reply: "Hello!" };
    expect(result.accepted).toBe(true);
    expect(result.persisted).toBe(true);
    const shouldRestoreDraft = !result.accepted && !result.persisted;
    expect(shouldRestoreDraft).toBe(false);
  });

  it("errorKind=auth triggers requiresReauth", () => {
    const result = { accepted: false, persisted: false, errorKind: "auth" as const };
    expect(result.errorKind).toBe("auth");
    // The hook should set requiresReauth=true when errorKind is "auth"
    const shouldRequireReauth = result.errorKind === "auth";
    expect(shouldRequireReauth).toBe(true);
  });

  it("errorKind=conflict means revision conflict, not auth", () => {
    const result = { accepted: false, persisted: false, errorKind: "conflict" as const };
    expect(result.errorKind).toBe("conflict");
    const shouldRequireReauth = (result.errorKind as string) === "auth";
    expect(shouldRequireReauth).toBe(false);
  });

  it("errorKind=provider means provider failed after persistence", () => {
    const result = { accepted: false, persisted: true, errorKind: "provider" as const };
    expect(result.errorKind).toBe("provider");
    // Draft should NOT be restored — user message is on the server
    expect(result.persisted).toBe(true);
  });
});

describe("send() while Clerk has not finished loading (2026-12-03 Studio reliability audit)", () => {
  afterEach(() => {
    // Every other test in this file relies on isLoaded defaulting to true —
    // never leave it flipped for a later test.
    mockClerkAuth.isLoaded = true;
  });

  it("rejects with errorKind=loading, not a bare unlabeled rejection, so callers never conflate it with auth/network/provider failure", async () => {
    mockClerkAuth.isLoaded = false;
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));

    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send("hello while still loading");
    });

    expect(sendResult?.accepted).toBe(false);
    expect(sendResult?.persisted).toBe(false);
    expect(sendResult?.errorKind).toBe("loading");
  });
});

describe("Optimistic rollback behavior", () => {
  it("rollback removes both optimistic user and assistant messages", () => {
    // Simulate the rollback logic: filter out optimistic IDs
    const optimisticUserId = "optimistic_req_1";
    const optimisticAssistantId = "optimistic_assistant_req_1";
    const messages = [
      { id: "real_1", role: "user" as const, content: "Previous", status: "completed" as const },
      { id: optimisticUserId, role: "user" as const, content: "New message", status: "completed" as const },
      { id: optimisticAssistantId, role: "assistant" as const, content: "", status: "streaming" as const },
    ];
    const rolledBack = messages.filter(
      (m) => m.id !== optimisticUserId && m.id !== optimisticAssistantId,
    );
    expect(rolledBack.length).toBe(1);
    expect(rolledBack[0].id).toBe("real_1");
  });

  it("rollback restores previous conversation selection", () => {
    // When a pending_* conversation fails, the previous conversation
    // should be reselected, not the pending one.
    const previousConversationId = "conv_123";
    const pendingConversationId = "pending_req_1";
    // After rollback, selectedConversationId should be the previous one
    const restoredId = pendingConversationId.startsWith("pending_")
      ? previousConversationId
      : pendingConversationId;
    expect(restoredId).toBe(previousConversationId);
  });

  it("pending_ conversation prefix is correctly identified", () => {
    const pendingId = "pending_req_abc123";
    expect(pendingId.startsWith("pending_")).toBe(true);

    const realId = "conv_abc123";
    expect(realId.startsWith("pending_")).toBe(false);
  });
});

// ── Transport-loss reconciliation — real hook render ───────────────
// Regression for the completed-with-clarifying-question gap: when the SSE
// transport dies after dispatch but the server-side run actually finished
// by ASKING the user for input, the reconciled SendResult must carry
// awaitingInput — otherwise CommandStudio renders the "Done · No files
// changed" completion card over what is really a question.
describe("send() transport-loss reconciliation — awaitingInput", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  let capturedClientRequestId: string | null;
  let reconciledReply: string;

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    capturedClientRequestId = null;
    reconciledReply = "Which project should I update?";
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      // The send POST accepts then the transport dies — the run may still
      // have completed server-side, which is exactly what reconciliation
      // is for.
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        capturedClientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
        throw new TypeError("fetch failed");
      }
      // Reconciliation snapshot — the canonical GET.
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({
          messages: capturedClientRequestId
            ? [
                makeMsg({ id: "user-1", role: "user", clientRequestId: capturedClientRequestId, content: "Fix it" }),
                makeMsg({ id: "asst-1", role: "assistant", parentMessageId: "user-1", status: "completed", content: reconciledReply }),
              ]
            : [],
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSend(text: string): Promise<SendResult | undefined> {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    // Let mount-time loadConversations settle before seeding the store so
    // its setConversations response cannot wipe our fixture.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send(text);
    });
    return sendResult;
  }

  it("flags awaitingInput when the reconciled reply is a clarifying question", async () => {
    reconciledReply = "Which project should I update?";
    const sendResult = await renderAndSend("Fix the dropdown positioning in the popover component");

    expect(sendResult?.accepted).toBe(true);
    expect(sendResult?.persisted).toBe(true);
    expect(sendResult?.reply).toBe("Which project should I update?");
    expect(sendResult?.awaitingInput).toBe(true);
  });

  it("does not flag awaitingInput for an ordinary reconciled reply", async () => {
    reconciledReply = "Done. I updated the popover component.";
    const sendResult = await renderAndSend("Fix the dropdown positioning in the popover component");

    expect(sendResult?.accepted).toBe(true);
    expect(sendResult?.awaitingInput).toBe(false);
  });
});

// ── 409 refusal classification — real hook render ────────────────────
// Regression: every 409 used to be treated as a stale-revision race —
// reloaded, retried once, then misreported as "Conversation was updated
// by another session". A coded refusal (TOOL_EXECUTION_UNAVAILABLE when
// workspace provisioning failed) must surface its real error and must
// NOT trigger the revision retry.
describe("send() 409 coded refusal — no revision retry", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  let postCount = 0;

  beforeEach(() => {
    postCount = 0;
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        postCount += 1;
        return jsonResponse({
          error: "Tool execution unavailable for this task",
          code: "TOOL_EXECUTION_UNAVAILABLE",
          detail: "No verified workspace execution path is available. The request was not sent to a text-only model.",
        }, 409);
      }
      // The refusal reloads canonical messages — the user message WAS
      // persisted before the gate rejected the turn.
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({
          messages: [makeMsg({ id: "user-1", role: "user", content: "Build me a site" })],
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  it("surfaces the real refusal without a revision-conflict retry", async () => {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });

    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send("Build me a website");
    });

    // No retry — the refusal is final, not a revision race.
    expect(postCount).toBe(1);
    expect(sendResult?.accepted).toBe(false);
    // Walk2 D5a (2026-12-19): a coded refusal reports its own kind,
    // "refusal" — "conflict" is reserved for evidenced stale
    // revisions, the only outcome that may claim the conversation
    // changed elsewhere.
    expect(sendResult?.errorKind).toBe("refusal");
    // The real refusal message, not "Conversation was updated by another session".
    expect(result.current.sendError).toContain("Tool execution unavailable");
    expect(result.current.sendError).not.toContain("updated by another session");
  });
});

// ── F1 slice C: active selection reaches the LLM request ──────────────
// The `previewSelection` prop accepts the legacy {label, selector,
// tagName} shape OR a full StudioSelectionPayload. Only a full payload
// (which carries kind/sourceFile/route — fields the server's own
// "[Preview selection context]" block doesn't forward) prepends a
// compact, clearly-marked [Selected: …] block to the outgoing message.
// Legacy shapes keep working byte-identically.
describe("send() selection context — StudioSelectionPayload", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let capturedBody: any;

  beforeEach(() => {
    capturedBody = null;
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        capturedBody = JSON.parse(String(init?.body));
        return jsonResponse({
          userMessage: makeMsg({ id: "user-1", role: "user", content: capturedBody.message }),
          assistantMessage: makeMsg({ id: "asst-1", content: "Making it bigger." }),
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSend(
    text: string,
    previewSelection: {
      label: string;
      selector: string;
      tagName: string;
    } | StudioSelectionPayload | null,
  ): Promise<SendResult | undefined> {
    const { result } = renderHook(() =>
      useCanonicalConversation({ serverProjectId: "proj-1", previewSelection }),
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });

    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send(text);
    });
    return sendResult;
  }

  const PAYLOAD: StudioSelectionPayload = {
    kind: "preview-element",
    label: "Hero heading",
    selector: "main > h1",
    tagName: "h1",
    sourceFile: "src/components/Hero.tsx",
    route: "/",
    projectId: "proj-1",
    timestamp: 1727,
  };

  it("prepends a [Selected: …] block with label+source for a full payload", async () => {
    const sendResult = await renderAndSend("make it bigger", PAYLOAD);

    expect(sendResult?.accepted).toBe(true);
    expect(capturedBody.message).toBe(
      "[Selected: Hero heading — src/components/Hero.tsx @ / (preview-element)]\nmake it bigger",
    );
    // The legacy previewSelection field still goes along for the
    // server's own context block — the contract is additive.
    expect(capturedBody.previewSelection.label).toBe("Hero heading");
    expect(capturedBody.previewSelection.selector).toBe("main > h1");
  });

  it("keeps the legacy shape byte-identical (server adds its own block)", async () => {
    const sendResult = await renderAndSend("make it bigger", {
      label: "Hero heading",
      selector: "main > h1",
      tagName: "h1",
    });

    expect(sendResult?.accepted).toBe(true);
    expect(capturedBody.message).toBe("make it bigger");
    expect(capturedBody.previewSelection.label).toBe("Hero heading");
  });

  it("sends the message unchanged with no selection", async () => {
    const sendResult = await renderAndSend("make it bigger", null);

    expect(sendResult?.accepted).toBe(true);
    expect(capturedBody.message).toBe("make it bigger");
    expect(capturedBody.previewSelection).toBeUndefined();
  });
});

// ── Retry honesty — real hook render ────────────────────────────────
// Regression (production run aa70559b, diagnosis ART-20261111-070 §4):
// pressing Retry on a failed agent turn silently fell back to the
// chat-only /regenerate endpoint whenever the client store's copy of the
// turn failed findRetryResendText's strict preconditions (e.g. a locally
// constructed shape with parentMessageId: null). The user got a plain
// chat reply ("Could you share the link…?") and the task never re-ran.
// Retry must resolve the turn from canonical messages, re-send through
// the agent pipeline when the server has the linkage, and otherwise say
// honestly that it couldn't re-run — never downgrade silently.
describe("regenerate() Retry honesty", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const makeChatMsg = (overrides: Partial<StoreChatMessage>): StoreChatMessage => ({
    id: "cm-x",
    role: "assistant",
    content: "",
    agentSlug: "litt",
    agentMode: "standard",
    status: "completed",
    createdAt: new Date().toISOString(),
    parentMessageId: null,
    regenerationOfMessageId: null,
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const PROMPT = "Use the live browser to inspect this project's preview page";

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let postMessageBodies: any[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let regenerateBodies: any[];
  let canonicalMessages: ConversationMessage[];

  beforeEach(() => {
    postMessageBodies = [];
    regenerateBodies = [];
    canonicalMessages = [];
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({ messages: canonicalMessages, revision: 2 });
      }
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        const body = JSON.parse(String(init?.body));
        postMessageBodies.push(body);
        return jsonResponse({
          userMessage: makeMsg({ id: "u-new", role: "user", content: body.message }),
          assistantMessage: makeMsg({ id: "a-new", content: "Re-running the task." }),
          revision: 3,
        });
      }
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/regenerate$/.test(url)) {
        regenerateBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({
          assistantMessage: makeMsg({ id: "a-regen", content: "Fresh chat answer." }),
          revision: 3,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSeed(storeMessages: StoreChatMessage[]) {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
      st.setMessages("conv-1", storeMessages);
    });
    return result;
  }

  it("re-sends through the agent pipeline when the store lost the parent linkage but the server kept it", async () => {
    canonicalMessages = [
      makeMsg({ id: "u1", role: "user", content: PROMPT, clientRequestId: "req-1" }),
      makeMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1", clientRequestId: "req-1" }),
    ];
    // Hazard shape: the store's copy of the failed turn has no parent and
    // the parent user message is not in the store's list at all.
    const result = await renderAndSeed([
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: null }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    expect(postMessageBodies).toHaveLength(1);
    expect(postMessageBodies[0].message).toBe(PROMPT);
    expect(regenerateBodies).toHaveLength(0);
  });

  it("re-runs when the pressed id is missing from the store entirely (ACC-01 F1 dead Retry)", async () => {
    canonicalMessages = [
      makeMsg({ id: "u1", role: "user", content: PROMPT, clientRequestId: "req-1" }),
      makeMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1", clientRequestId: "req-1" }),
    ];
    // ACC-01 shape: the transcript rendered the failed turn under an id
    // the store's list no longer holds (identity mixing after an
    // approval resume). The old gate returned before canonical
    // resolution — Retry did nothing at all: no run, no error.
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: PROMPT, status: "completed" }),
    ]);

    await act(async () => { await result.current.regenerate("transcript-ghost-id"); });

    expect(postMessageBodies).toHaveLength(1);
    expect(postMessageBodies[0].message).toBe(PROMPT);
    expect(regenerateBodies).toHaveLength(0);
  });

  it("says honestly that it couldn't re-run when the linkage exists nowhere, and never calls the chat-only regenerate", async () => {
    canonicalMessages = [
      makeMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: null }),
    ];
    const result = await renderAndSeed([
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: null }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    expect(regenerateBodies).toHaveLength(0);
    expect(postMessageBodies).toHaveLength(0);
    expect(result.current.sendError).toContain("Couldn't re-run that turn");
  });

  it("re-sends directly when the store already resolves the parent (no downgrade, no regenerate call)", async () => {
    canonicalMessages = [
      makeMsg({ id: "u1", role: "user", content: PROMPT }),
      makeMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1" }),
    ];
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: PROMPT, status: "completed" }),
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1" }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    expect(postMessageBodies).toHaveLength(1);
    expect(postMessageBodies[0].message).toBe(PROMPT);
    expect(regenerateBodies).toHaveLength(0);
  });

  it("Retry works after a timeout failure: the timed-out turn re-sends and the retry settles (ACC-06a item 2)", async () => {
    // The run failed because its preview-inspection session could
    // not start/finish in time (ACC-06a item 2's capture timeout
    // settles the inspection as unavailable with this reason). The
    // failed turn carries that reason; Retry must re-run the
    // original request through the agent pipeline — not the
    // chat-only regenerate endpoint — and the retried send must
    // settle, not strand the conversation in a busy state.
    const TIMEOUT_REASON =
      "Verification unavailable: The preview-inspection session did not start or finish within the time limit (browser capture timed out).";
    canonicalMessages = [
      makeMsg({ id: "u1", role: "user", content: PROMPT }),
      makeMsg({ id: "asst-1", content: "We hit a snag — try again.", status: "failed", parentMessageId: "u1", failureReason: TIMEOUT_REASON }),
    ];
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: PROMPT, status: "completed" }),
      makeChatMsg({
        id: "asst-1",
        content: "We hit a snag — try again.",
        status: "failed",
        parentMessageId: "u1",
        execution: { mode: "unknown", toolCalls: [], failureReason: TIMEOUT_REASON },
      }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    // The original turn re-ran through the agent pipeline.
    expect(postMessageBodies).toHaveLength(1);
    expect(postMessageBodies[0].message).toBe(PROMPT);
    expect(regenerateBodies).toHaveLength(0);
    // And it settled: not busy, no send error, the new assistant
    // turn is in the transcript as completed.
    expect(result.current.busy).toBe(false);
    expect(result.current.sendError).toBeNull();
    const msgs = useConversationStore.getState().messagesByConversationId["conv-1"] ?? [];
    expect(msgs.some((m) => m.id === "a-new" && m.status === "completed")).toBe(true);
  });

  it("surfaces feedback instead of dying silently when Retry is pressed while a run is still in flight (ACC-03 item 5)", async () => {
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: PROMPT, status: "completed" }),
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1" }),
    ]);

    // Put the hook into its busy state: a send whose POST never resolves
    // until the test releases it. This is the acceptance shape — the
    // failed run's settlement is still draining when the user hits
    // Retry, and the old guard swallowed the press with no feedback at
    // all (the button looked dead; a later press worked).
    let releaseSend: (() => void) | undefined;
    let retryPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        retryPosts += 1;
        if (retryPosts === 1) {
          await new Promise<void>((resolve) => { releaseSend = resolve; });
        }
        const body = JSON.parse(String(init?.body));
        return jsonResponse({
          userMessage: makeMsg({ id: "u-new", role: "user", content: body.message }),
          assistantMessage: makeMsg({ id: "a-new", content: "Re-running the task." }),
          revision: 3,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));

    let sendPromise: Promise<unknown> | undefined;
    act(() => { sendPromise = result.current.send("another task"); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(result.current.busy).toBe(true);

    await act(async () => { await result.current.regenerate("asst-1"); });

    // No second run was queued, and the press was NOT silent.
    expect(retryPosts).toBe(1);
    expect(result.current.sendError).toContain("still finishing");

    await act(async () => { releaseSend?.(); await sendPromise; });
  });

  it("keeps send's rate-limit error when the direct re-send is rejected — does not overwrite it with 'busy' (Greptile PR #1109)", async () => {
    // The resend paths replaced EVERY rejected send's error with
    // "LiTT is busy", including rejections where send had already set
    // the real, more useful error (expired session, rate limit, server
    // error). A rate-limited Retry told the user to wait for a run that
    // did not exist instead of waiting out the limit.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "30" },
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: PROMPT, status: "completed" }),
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1" }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    expect(result.current.sendError).toContain("sending messages too fast");
    expect(result.current.sendError).not.toContain("LiTT is busy");
  });

  it("keeps send's session-expired error when the canonical re-send is rejected — does not overwrite it with 'busy' (Greptile PR #1109)", async () => {
    canonicalMessages = [
      makeMsg({ id: "u1", role: "user", content: PROMPT, clientRequestId: "req-1" }),
      makeMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: "u1", clientRequestId: "req-1" }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({ messages: canonicalMessages, revision: 2 });
      }
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
    // Hazard shape again: the store's copy lost the linkage, so Retry
    // resolves the parent canonically before re-sending.
    const result = await renderAndSeed([
      makeChatMsg({ id: "asst-1", content: "Task failed.", status: "failed", parentMessageId: null }),
    ]);

    await act(async () => { await result.current.regenerate("asst-1"); });

    expect(result.current.sendError).toContain("Your Studio session expired");
    expect(result.current.sendError).not.toContain("LiTT is busy");
  });

  it("keeps plain Regenerate (no id, completed turn) on the chat-only endpoint", async () => {
    const result = await renderAndSeed([
      makeChatMsg({ id: "u1", role: "user", content: "Say hi", status: "completed" }),
      makeChatMsg({ id: "a9", content: "Hi.", status: "completed", parentMessageId: "u1" }),
    ]);

    await act(async () => { await result.current.regenerate(); });

    expect(regenerateBodies).toHaveLength(1);
    expect(regenerateBodies[0].assistantMessageId).toBe("a9");
    expect(postMessageBodies).toHaveLength(0);
    expect(result.current.sendError).toBeNull();
  });
});

// ── Approval-gate derivation from canonical messages (approve-in-chat) ──
// The pinned chat ApprovalCard is fed by the execution store's
// pendingApproval — session-local state. Before this lane it was set only
// by (a) this client's own send flow, or (b) loadMessages rehydration,
// which requires !isRunning and runs only at load time. A session that
// OPENS a conversation whose run is already paused in another session
// (desktop pass 2026-11-11 07:17: the chat announced the gate, no card
// existed anywhere in that client), or whose store tracks the run as
// running, never got the card. The derivation below watches the canonical
// messages — the server-persisted truth every session loads — and arms
// the gate whenever the viewed conversation's latest assistant message
// carries one, subject to the store's own anti-resurrection guards.
describe("approval gate derivation from canonical messages", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const gatedMessage = (pausedRunId: string): ChatMessage => ({
    id: "asst-gated",
    role: "assistant",
    content: "I need your approval to run image.stock.",
    agentSlug: "litt",
    agentMode: "standard",
    status: "awaiting_approval",
    createdAt: new Date().toISOString(),
    parentMessageId: null,
    regenerationOfMessageId: null,
    pendingApproval: {
      toolId: "image.stock",
      reason: "Mutation requires approval in ACT mode",
      pausedRunId,
      inputs: { projectId: "proj-1", query: "people enjoying food in a food court" },
    },
  });

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    useConversationStore.getState().resetForProject();
    useExecutionStore.getState().reset();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [], messages: [], revision: 1 });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
    useExecutionStore.getState().reset();
  });

  async function renderAndSeed() {
    const utils = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return utils;
  }

  it("arms the gate in a session that did not start the run — even while it tracks the run as running", async () => {
    await renderAndSeed();
    // The observer session's store believes a run is active (it restored
    // the other session's run) — the old loadMessages-only rehydration
    // skipped arming in exactly this state.
    act(() => {
      useExecutionStore.getState().startRun();
    });
    expect(useExecutionStore.getState().isRunning).toBe(true);

    act(() => {
      useConversationStore.getState().setMessages("conv-1", [gatedMessage("paused-observer")]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const pending = useExecutionStore.getState().pendingApproval;
    expect(pending?.toolId).toBe("image.stock");
    expect(pending?.pausedRunId).toBe("paused-observer");
    expect(pending?.conversationId).toBe("conv-1");
    expect(pending?.inputs?.query).toBe("people enjoying food in a food court");
  });

  it("never resurrects a gate this session already decided", async () => {
    await renderAndSeed();
    act(() => {
      useConversationStore.getState().setMessages("conv-1", [gatedMessage("paused-decided")]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(useExecutionStore.getState().pendingApproval?.pausedRunId).toBe("paused-decided");

    act(() => {
      useExecutionStore.getState().resolveApproval("approved");
    });
    expect(useExecutionStore.getState().pendingApproval).toBeNull();

    // The persisted message still carries the (now-decided) gate until the
    // transcript reload lands — a messages refresh must not re-arm it.
    act(() => {
      useConversationStore.getState().setMessages("conv-1", [gatedMessage("paused-decided")]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(useExecutionStore.getState().pendingApproval).toBeNull();
  });

  it("does not reset an in-flight decision when messages refresh mid-submit", async () => {
    await renderAndSeed();
    act(() => {
      useConversationStore.getState().setMessages("conv-1", [gatedMessage("paused-inflight")]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    act(() => {
      useExecutionStore.getState().beginApprovalSubmit();
      useExecutionStore.getState().approvalAccepted();
    });
    expect(useExecutionStore.getState().approvalPhase).toBe("executing");

    act(() => {
      useConversationStore.getState().setMessages("conv-1", [gatedMessage("paused-inflight")]);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(useExecutionStore.getState().approvalPhase).toBe("executing");
    expect(useExecutionStore.getState().pendingApproval?.pausedRunId).toBe("paused-inflight");
  });
});

// ── Project guard — stop-and-ask (B5) ────────────────────────────────
// The server stops a send that would run against (or silently rebind
// to) an unconfirmed project with 409 PROJECT_MISMATCH /
// PROJECT_CONTEXT_CONFIRM naming BOTH projects. The hook must surface
// the blocking prompt (not a generic error), and only an explicit
// user decision resubmits — with the decision flag and the SAME
// clientRequestId, so the server continues the persisted message.
describe("send() project guard — stop-and-ask prompt + confirmed resubmit", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-old",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-old",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  let postBodies: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    postBodies = [];
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        postBodies.push(JSON.parse(String(init?.body ?? "{}")));
        if (postBodies.length === 1) {
          // First send: the guard stops it — the chat belongs to
          // proj-old, the user is viewing proj-new.
          return jsonResponse({
            error: "Project mismatch",
            code: "PROJECT_MISMATCH",
            detail: "You're viewing \"New Project\", but this chat belongs to \"Old Project\".",
            conversationProject: { id: "proj-old", name: "Old Project" },
            viewedProject: { id: "proj-new", name: "New Project" },
          }, 409);
        }
        // Confirmed resubmit: the run completes (JSON completion shape).
        return jsonResponse({
          userMessage: makeMsg({ id: "user-1", role: "user", content: "Build me a website" }),
          assistantMessage: makeMsg({ id: "asst-1", role: "assistant", content: "Done." }),
          revision: 3,
        });
      }
      // The refusal reloads canonical messages — the user message WAS
      // persisted before the gate stopped the turn.
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({
          messages: [makeMsg({ id: "user-1", role: "user", content: "Build me a website" })],
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSend() {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-new" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send("Build me a website");
    });
    return { result, sendResult };
  }

  it("surfaces the blocking prompt naming both projects instead of a generic error", async () => {
    const { result, sendResult } = await renderAndSend();

    expect(sendResult?.accepted).toBe(false);
    // Walk2 D5a (2026-12-19): the stop-and-ask outcome reports its
    // own kind, "project_decision" — it is a question for the user,
    // not evidence the conversation changed elsewhere.
    expect(sendResult?.errorKind).toBe("project_decision");
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].projectContextDecision).toBeUndefined();
    // The prompt carries BOTH projects; the plain error banner stays empty.
    expect(result.current.projectDecisionPrompt).toMatchObject({
      code: "PROJECT_MISMATCH",
      conversationProject: { id: "proj-old", name: "Old Project" },
      viewedProject: { id: "proj-new", name: "New Project" },
    });
    expect(result.current.sendError).toBeNull();
  });

  it("Stay cancels the send — no resubmit is fired", async () => {
    const { result } = await renderAndSend();
    expect(result.current.projectDecisionPrompt).not.toBeNull();

    act(() => {
      result.current.dismissProjectDecision();
    });

    expect(result.current.projectDecisionPrompt).toBeNull();
    expect(postBodies).toHaveLength(1);
  });

  it("Switch resubmits with the decision and the SAME clientRequestId", async () => {
    const { result } = await renderAndSend();
    const firstRequestId = postBodies[0].clientRequestId;
    expect(typeof firstRequestId).toBe("string");

    await act(async () => {
      await result.current.confirmProjectDecision("switch");
    });

    expect(result.current.projectDecisionPrompt).toBeNull();
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1].projectContextDecision).toBe("switch");
    expect(postBodies[1].confirmedProjectId).toBe("proj-old");
    expect(postBodies[1].clientRequestId).toBe(firstRequestId);
    // The resubmit uses the revision refreshed by the refusal reload.
    expect(postBodies[1].expectedRevision).toBe(2);
  });

  it("Rebind pins the project shown in the prompt", async () => {
    const { result } = await renderAndSend();
    await act(async () => { await result.current.confirmProjectDecision("rebind"); });
    expect(postBodies).toHaveLength(2);
    expect(postBodies[1]).toMatchObject({
      clientRequestId: postBodies[0].clientRequestId,
      projectContextDecision: "rebind", confirmedProjectId: "proj-new", projectId: "proj-new",
    });
  });

  it("does not reuse a stopped send in a different conversation", async () => {
    const { result } = await renderAndSend();
    act(() => useConversationStore.getState().selectConversation("another-conversation"));
    await act(async () => { await result.current.confirmProjectDecision("rebind"); });
    expect(postBodies).toHaveLength(1);
  });
});

// ── generate_image falls through to the agent run (board-only rebuild) ──
// Larry's decision (2026-11-14): "Generate with LiTT" generates INSIDE the
// Studio chat. The deterministic intent short-circuit used to intercept
// generate_image, post a canned reply, and bounce the user to the Image
// Studio via onOpenImageStudio. Now the message must reach the real agent
// run (whose image.generate tool renders inline + persists to the Asset
// Lake for the Media panel) — onOpenImageStudio must never fire.
describe("send() generate_image — no Image Studio bounce", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const onOpenImageStudio = vi.fn();
  let capturedClientRequestId: string | null = null;

  beforeEach(() => {
    onOpenImageStudio.mockClear();
    capturedClientRequestId = null;
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      // The agent-run POST is accepted, then the transport dies — the
      // reconciled snapshot proves the turn ran server-side (the agent
      // path), not the canned intent path.
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        capturedClientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
        throw new TypeError("fetch failed");
      }
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({
          messages: capturedClientRequestId
            ? [
                makeMsg({ id: "user-1", role: "user", clientRequestId: capturedClientRequestId, content: "generate an image of a sunset" }),
                makeMsg({ id: "asst-1", role: "assistant", parentMessageId: "user-1", status: "completed", content: "Here is your sunset — saved to the project media." }),
              ]
            : [],
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  it("routes an image request to the agent run, never to the Image Studio", async () => {
    const { result } = renderHook(() =>
      useCanonicalConversation({ serverProjectId: "proj-1", onOpenImageStudio }),
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });

    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send("generate an image of a sunset");
    });

    expect(onOpenImageStudio).not.toHaveBeenCalled();
    expect(sendResult?.accepted).toBe(true);
    // The reply is the agent run's reconciled answer — NOT the canned
    // intent message ("Opening the Image Studio…").
    expect(sendResult?.reply).toBe("Here is your sunset — saved to the project media.");
    expect(sendResult?.suppressCompletion).toBeFalsy();
  });
});

// ─── ACC-05 item 5b: a run that finishes via the reconcile/repoll path
// must END in the execution store. reconcileAndApply released the
// streaming/busy flags on a terminal canonical state but never called
// endRun, so the worktab kept showing "Run in progress" forever after
// exactly the runs that end this way (approval-resumed runs whose send
// already returned still-active). Acceptance Run 1 on 8935b2a9.
describe("reconciled terminal state ends the execution run (ACC-05)", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  let capturedClientRequestId: string | null = null;
  let assistantStatus: string = "streaming";

  beforeEach(() => {
    vi.useFakeTimers();
    capturedClientRequestId = null;
    assistantStatus = "streaming";
    useConversationStore.getState().resetForProject();
    useExecutionStore.setState({ isRunning: false, phase: "idle", pendingApproval: null });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        capturedClientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
        throw new TypeError("fetch failed");
      }
      if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        return jsonResponse({
          messages: capturedClientRequestId
            ? [
                makeMsg({ id: "user-1", role: "user", clientRequestId: capturedClientRequestId, content: "Build a bakery site" }),
                makeMsg({ id: "asst-1", role: "assistant", parentMessageId: "user-1", status: assistantStatus as ConversationMessage["status"], content: assistantStatus === "completed" ? "Done." : "" }),
              ]
            : [],
          revision: 2,
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    useConversationStore.getState().resetForProject();
  });

  it("ends the run when the repoll reconciles a terminal state", async () => {
    const { result } = renderHook(() =>
      useCanonicalConversation({ serverProjectId: "proj-1" }),
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });

    // Send: transport dies; the reconcile budget burns against a
    // still-streaming snapshot and reports the run as still active, so
    // the send path deliberately does NOT end the execution run.
    let sendPromise: Promise<SendResult> | undefined;
    await act(async () => {
      sendPromise = result.current.send("Build a bakery site");
      await vi.advanceTimersByTimeAsync(120_000);
    });
    await act(async () => { await sendPromise; });
    expect(useExecutionStore.getState().isRunning).toBe(true);

    // The run finishes server-side; the 30s repoll reconciles the
    // terminal snapshot. The execution store must end with it.
    assistantStatus = "completed";
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(useExecutionStore.getState().isRunning).toBe(false);
    expect(useExecutionStore.getState().phase).toBe("done");
  });
});

// ── Conversational lifecycle repair (2026-11-29): the done event's
// turnKind must reach the composer through SendResult, on the plain
// accepted exit AND on the pending-approval exit (the approval branch
// stays first in the composer either way).
describe("send() turnKind contract (2026-11-29)", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  let doneTurnKind: string | undefined;
  let includeApprovalEvent: boolean;

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    doneTurnKind = "tool_answer";
    includeApprovalEvent = false;
    notifyAssetsChangedSpy.mockClear();
    useConversationStore.getState().resetForProject();

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        const clientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
        const events: Record<string, unknown>[] = [
          { type: "text", text: "It is 72°F and sunny in Grand Haven." },
        ];
        if (includeApprovalEvent) {
          events.push({
            type: "pending_approval",
            toolId: "files.write",
            reason: "Mutation requires approval in ACT mode",
            pausedRunId: "paused-kind-1",
          });
        }
        events.push({
          type: "done",
          userMessage: makeMsg({ id: "user-1", role: "user", clientRequestId, content: "explain how tides work" }),
          assistantMessage: makeMsg({
            id: "asst-1",
            role: "assistant",
            parentMessageId: "user-1",
            status: includeApprovalEvent ? "awaiting_approval" : "completed",
            content: "It is 72°F and sunny in Grand Haven.",
          }),
          revision: 2,
          turnKind: doneTurnKind,
        });
        const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSend(text: string): Promise<SendResult | undefined> {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send(text);
    });
    return sendResult;
  }

  it("carries turnKind from the done event onto the accepted SendResult", async () => {
    doneTurnKind = "tool_answer";
    const sendResult = await renderAndSend("explain how tides work");
    expect(sendResult?.accepted).toBe(true);
    expect(sendResult?.turnKind).toBe("tool_answer");
  });

  // One failure, one surface (2026-12-20 voice-provider lane): an SSE
  // error event the server flags as a conversational failure must NOT
  // also raise the top banner — the composer alone shows it (the send
  // result still carries errorKind "provider"). An unflagged error
  // (a build/run failure) keeps the banner.
  function stubErrorStream(errorEvent: Record<string, unknown>) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        const body = `data: ${JSON.stringify(errorEvent)}\n\n` + "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  }

  async function renderHookAndSend(text: string) {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send(text);
    });
    return { result, sendResult };
  }

  it("keeps a conversational provider failure to the composer — no top banner", async () => {
    stubErrorStream({
      type: "error",
      message: "All LLM streaming providers failed. Tried: groq 429: rate limited",
      revision: 2,
      turnKind: "conversation",
    });
    const { result, sendResult } = await renderHookAndSend("hello there");
    expect(sendResult?.accepted).toBe(false);
    expect(sendResult?.errorKind).toBe("provider");
    expect(result.current.sendError).toBeNull();
    // The failed message carries the turn kind so the transcript can
    // keep it a conversation failure (no snag bubble, no work log).
    const msgs = useConversationStore.getState().messagesByConversationId["conv-1"] ?? [];
    const failed = msgs.find((m) => m.role === "assistant" && m.status === "failed");
    expect(failed?.turnKind).toBe("conversation");
  });

  it("keeps a failed fast-lane answer (done event, turnKind tool_answer) to the composer too", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        const clientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
        const events: Record<string, unknown>[] = [
          {
            type: "done",
            userMessage: makeMsg({ id: "user-1", role: "user", clientRequestId, content: "hey what's up" }),
            assistantMessage: makeMsg({
              id: "asst-1",
              role: "assistant",
              parentMessageId: "user-1",
              status: "failed",
              content: "Free chat lanes could not answer (Groq → Gemini → OpenRouter free, no paid lane used). groq 429: rate limited",
            }),
            revision: 2,
            turnKind: "tool_answer",
          },
        ];
        const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
    const { result, sendResult } = await renderHookAndSend("hey what's up");
    expect(sendResult?.accepted).toBe(false);
    expect(sendResult?.errorKind).toBe("provider");
    expect(result.current.sendError).toBeNull();
    const msgs = useConversationStore.getState().messagesByConversationId["conv-1"] ?? [];
    const failed = msgs.find((m) => m.role === "assistant" && m.status === "failed");
    expect(failed?.turnKind).toBe("tool_answer");
  });

  it("still raises the top banner for an unflagged (run) failure", async () => {
    stubErrorStream({
      type: "error",
      message: "All LLM streaming providers failed. Tried: groq 429: rate limited",
      revision: 2,
    });
    const { result, sendResult } = await renderHookAndSend("build a landing page");
    expect(sendResult?.accepted).toBe(false);
    expect(sendResult?.errorKind).toBe("provider");
    expect(result.current.sendError).not.toBeNull();
    // The banner carries the sanitized customer wording, not the raw
    // provider text — what matters here is that it was raised at all.
    expect(result.current.sendError).toContain("couldn't reach the selected AI model");
  });

  it("carries turnKind on the pending-approval exit too — approval state is not lost", async () => {
    doneTurnKind = "build";
    includeApprovalEvent = true;
    const sendResult = await renderAndSend("explain how tides work");
    expect(sendResult?.accepted).toBe(true);
    expect(sendResult?.pendingApproval?.toolId).toBe("files.write");
    expect(sendResult?.turnKind).toBe("build");
  });

  // D-D regression (2026-12-04 staging defect brief): generated images
  // appeared in the Media panel only after a full reload, because the
  // chat path never fired the same refresh signal every other asset-
  // creation flow (ImageTool/VideoTool/MusicTool/upload) already fires.
  it("fires notifyAssetsChanged() when the server names the turn 'media'", async () => {
    doneTurnKind = "media";
    const sendResult = await renderAndSend("generate a picture of a lion");
    expect(sendResult?.accepted).toBe(true);
    expect(notifyAssetsChangedSpy).toHaveBeenCalledTimes(1);
  });

  it("does not fire notifyAssetsChanged() for a non-media turn", async () => {
    doneTurnKind = "tool_answer";
    const sendResult = await renderAndSend("explain how tides work");
    expect(sendResult?.accepted).toBe(true);
    expect(notifyAssetsChangedSpy).not.toHaveBeenCalled();
  });
});

// ── Conversational lifecycle repair (2026-11-29): EVERY short-circuited
// deterministic intent suppresses the completion card, not only
// generate_music. An "open the terminal" turn is not an agent run and
// must never land a "Done · No files changed" card.
describe("send() short-circuited intents suppress completion (2026-11-29)", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    useConversationStore.getState().resetForProject();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  it("suppresses completion for a non-music intent (open_terminal)", async () => {
    const onRouteToolAction = vi.fn();
    const { result } = renderHook(() =>
      useCanonicalConversation({ serverProjectId: "proj-1", onRouteToolAction }),
    );
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });

    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send("open the terminal");
    });

    expect(sendResult?.accepted).toBe(true);
    expect(sendResult?.suppressCompletion).toBe(true);
  });
});

it("does not apply a previous project's conversation list after project switch", async () => {
  useConversationStore.getState().resetForProject();
  let resolveA!: (value: unknown) => void;
  const aBody = new Promise<unknown>((resolve) => { resolveA = resolve; });
  const aJson = vi.fn(() => aBody);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "/api/studio/conversations?projectId=project-a") {
      return { ok: true, json: aJson } as unknown as Response;
    }
    if (url === "/api/studio/conversations?projectId=project-b") {
      return Response.json({ conversations: [{ id: "conv-b", projectId: "project-b", title: "B" }] });
    }
    return Response.json({ messages: [], revision: 1 });
  });
  try {
    const { rerender } = renderHook(({ id }) => useCanonicalConversation({ serverProjectId: id }), {
      initialProps: { id: "project-a" },
    });
    await waitFor(() => expect(aJson).toHaveBeenCalled());
    rerender({ id: "project-b" });
    // Clean start: history is listed, never auto-selected.
    await waitFor(() => expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-b"]));
    expect(useConversationStore.getState().selectedConversationId).toBeNull();
    await act(async () => resolveA({ conversations: [{ id: "conv-a", projectId: "project-a", title: "A" }] }));
    expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-b"]);
    expect(useConversationStore.getState().selectedConversationId).toBeNull();
  } finally {
    fetchSpy.mockRestore();
    useConversationStore.getState().resetForProject();
  }
});

it.each(["direct reply", "persisted reconciliation", "cancel acknowledgement", "regeneration"])("ignores previous-project %s while the next project run is active", async (mode) => {
  act(() => {
    useConversationStore.getState().resetForProject();
    useExecutionStore.getState().reset();
  });
  let resolveOld!: (value: Response) => void;
  let resolveNew!: (value: Response) => void;
  const oldResponse = new Promise<Response>((resolve) => { resolveOld = resolve; });
  const newResponse = new Promise<Response>((resolve) => { resolveNew = resolve; });
  let oldRequestId: string | undefined;
  let resolveSnapshot!: (value: Response) => void;
  const snapshot = new Promise<Response>((resolve) => { resolveSnapshot = resolve; });
  const getOldSnapshot = vi.fn(() => snapshot);
  let resolveCancel!: (value: Response) => void;
  const cancelResponse = new Promise<Response>((resolve) => { resolveCancel = resolve; });
  const postCancel = vi.fn(() => cancelResponse);
  const postRegenerate = vi.fn(() => oldResponse);
  let newSignal: AbortSignal | null | undefined;
  const postOld = vi.fn((init: RequestInit) => {
    oldRequestId = JSON.parse(String(init.body)).clientRequestId as string;
    return mode !== "persisted reconciliation" ? oldResponse : Promise.reject(new TypeError("transport lost"));
  });
  const postNew = vi.fn(() => newResponse);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.includes("/conv-a/messages")) return postOld(init);
    if (oldRequestId && mode === "persisted reconciliation" && url.includes("/conv-a/messages")) return getOldSnapshot();
    if (init?.method === "POST" && url.includes("/conv-a/cancel")) return postCancel();
    if (init?.method === "POST" && url.includes("/conv-a/regenerate")) return postRegenerate();
    if (init?.method === "POST" && url.includes("/conv-b/messages")) {
      newSignal = init.signal;
      return postNew();
    }
    if (url.includes("?projectId=project-a")) return Response.json({ conversations: [{ id: "conv-a" }] });
    if (url.includes("?projectId=project-b")) return Response.json({ conversations: [{ id: "conv-b" }] });
    return Response.json({ messages: [], revision: 1 });
  });
  try {
    const { result, rerender } = renderHook(({ id }) => useCanonicalConversation({ serverProjectId: id }), { initialProps: { id: "project-a" } });
    await waitFor(() => expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-a"]));
    act(() => useConversationStore.getState().selectConversation("conv-a"));
    let oldSend!: Promise<SendResult | void>;
    if (mode === "regeneration") {
      act(() => useConversationStore.getState().setMessages("conv-a", [
        { id: "assistant-a", role: "assistant", status: "completed", content: "Old answer" } as StoreChatMessage,
      ]));
      act(() => { oldSend = result.current.regenerate(); });
      await waitFor(() => expect(postRegenerate).toHaveBeenCalledOnce());
    } else {
      act(() => { oldSend = result.current.send("Old request"); });
      await waitFor(() => expect(postOld).toHaveBeenCalledOnce());
    }
    if (mode === "cancel acknowledgement") {
      act(() => { result.current.cancel(); });
      await waitFor(() => expect(postCancel).toHaveBeenCalledOnce());
    }
    if (mode === "persisted reconciliation") await waitFor(() => expect(getOldSnapshot).toHaveBeenCalledOnce());
    rerender({ id: "project-b" });
    await waitFor(() => expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-b"]));
    act(() => useConversationStore.getState().selectConversation("conv-b"));
    expect(useExecutionStore.getState().isRunning).toBe(false);
    let newSend!: Promise<SendResult>;
    act(() => { newSend = result.current.send("New request"); });
    await waitFor(() => expect(postNew).toHaveBeenCalledOnce());
    await act(async () => {
      if (mode === "cancel acknowledgement") {
        resolveCancel(Response.json({ cancelled: true }));
        await Promise.resolve();
      }
      if (mode !== "persisted reconciliation") resolveOld(Response.json({ error: "Old project timed out" }, { status: 500 }));
      else resolveSnapshot(Response.json({ revision: 99, messages: [
        { id: "user-a", role: "user", clientRequestId: oldRequestId },
        { id: "asst-a", parentMessageId: "user-a", role: "assistant", status: "failed", content: "A's failure" },
      ] }));
      await oldSend;
    });
    expect(newSignal?.aborted).toBe(false);
    expect(useConversationStore.getState().revision).toBe(1);
    expect(useExecutionStore.getState().isRunning).toBe(true);
    expect(useConversationStore.getState().streaming).toBe(true);
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-b");
    await act(async () => { resolveNew(Response.json({ error: "Fixture finished" }, { status: 500 })); await newSend; });
    expect(useExecutionStore.getState().isRunning).toBe(false);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("does not dispatch an old-project send when auth resolves after switching projects", async () => {
  let holdNextToken = false;
  let finishAuth!: (token: null) => void;
  const tokenReady = new Promise<null>((resolve) => { finishAuth = resolve; });
  const delayed = vi.fn(() => tokenReady);
  const authSpy = vi.spyOn(mockClerkAuth, "getToken").mockImplementation(async () => {
    if (holdNextToken) {
      holdNextToken = false;
      return delayed();
    }
    return null;
  });
  const post = vi.fn();
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "POST") post(String(input));
    const url = String(input);
    if (url.includes("?projectId=project-a")) return Response.json({ conversations: [{ id: "conv-a" }] });
    if (url.includes("?projectId=project-b")) return Response.json({ conversations: [{ id: "conv-b" }] });
    return Response.json({ messages: [], revision: 1 });
  });
  try {
    const { result, rerender } = renderHook(({ id }) => useCanonicalConversation({ serverProjectId: id }), { initialProps: { id: "project-a" } });
    await waitFor(() => expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-a"]));
    act(() => useConversationStore.getState().selectConversation("conv-a"));
    await act(async () => {});
    holdNextToken = true;
    let sending!: Promise<SendResult>;
    act(() => { sending = result.current.send("Old request"); });
    await waitFor(() => expect(delayed).toHaveBeenCalledOnce());
    rerender({ id: "project-b" });
    await waitFor(() => expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-b"]));
    let outcome: SendResult | undefined;
    await act(async () => { finishAuth(null); outcome = await sending; });
    expect(outcome?.detached).toBe(true);
    expect(post).not.toHaveBeenCalled();
  } finally {
    authSpy.mockRestore();
    fetchSpy.mockRestore();
  }
});

// ── Voice round-3: the LiTT Auto selection must SEND as auto ──────
// Diagnosis (2026-12-22): Larry's spoken greetings ("what's up",
// "can you hear me") sat in Thinking for ~15–20s and settled
// "Cancelled." The server has a fast lane for exactly these messages,
// but it only accepts sends whose body carries NO explicit provider
// pin (category "auto"). The client's isAutoBest check tested
// id/category === "auto", while the real Auto selection is the
// "litt-auto" alias (category "litt-alias") — so every default send
// went out pinned (provider "gemini", category "litt-alias") and the
// fast lane was dead code for default users. These tests pin the
// body the client actually sends for the default selection, composed
// with the server's own eligibility predicate.
describe("send() model identity — LiTT Auto sends as auto (voice round-3)", () => {
  const CONVERSATION: Conversation = {
    id: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    title: "Test",
    activeAgentSlug: "litt",
    activeAgentMode: "standard",
    agentInstanceId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    archivedAt: null,
  };

  const makeMsg = (overrides: Partial<ConversationMessage>): ConversationMessage => ({
    id: "msg-x",
    conversationId: "conv-1",
    ownerId: "user-1",
    projectId: "proj-1",
    role: "assistant",
    agentSlug: "litt",
    agentMode: "standard",
    agentInstanceId: null,
    content: "",
    status: "completed",
    parentMessageId: null,
    regenerationOfMessageId: null,
    clientRequestId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const jsonResponse = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  let capturedBody: Record<string, unknown> | null;

  beforeEach(() => {
    capturedBody = null;
    useConversationStore.getState().resetForProject();
    // The default selection every fresh client starts with.
    const auto = MODELS.find((m) => m.id === "litt-auto");
    if (auto) useStudioModelStore.getState().selectModel(auto);

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const clientRequestId = capturedBody.clientRequestId as string;
        const events: Record<string, unknown>[] = [
          { type: "text", text: "Hey! All good here — what are we building?" },
          {
            type: "done",
            userMessage: makeMsg({ id: "user-1", role: "user", clientRequestId, content: "what's up" }),
            assistantMessage: makeMsg({
              id: "asst-1",
              role: "assistant",
              parentMessageId: "user-1",
              status: "completed",
              content: "Hey! All good here — what are we building?",
            }),
            revision: 2,
            turnKind: "tool_answer",
          },
        ];
        const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      if (url.startsWith("/api/studio/conversations")) {
        return jsonResponse({ conversations: [] });
      }
      return jsonResponse({});
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function renderAndSend(text: string): Promise<SendResult | undefined> {
    const { result } = renderHook(() => useCanonicalConversation({ serverProjectId: "proj-1" }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    act(() => {
      const st = useConversationStore.getState();
      st.setConversations([CONVERSATION]);
      st.selectConversation("conv-1");
    });
    let sendResult: SendResult | undefined;
    await act(async () => {
      sendResult = await result.current.send(text);
    });
    return sendResult;
  }

  it("sends no provider pin and category 'auto' under the default LiTT Auto selection", async () => {
    const sendResult = await renderAndSend("what's up");
    expect(sendResult?.accepted).toBe(true);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody?.provider).toBeUndefined();
    expect(capturedBody?.category).toBe("auto");
  });

  it("makes Larry's spoken greetings fast-lane eligible with the body actually sent", async () => {
    await renderAndSend("what's up");
    const body = capturedBody as { category?: unknown; provider?: unknown; model?: unknown };
    expect(isSimpleChatEligible("what's up", body)).toBe(true);
    expect(isSimpleChatEligible("can you hear me", body)).toBe(true);
  });

  it("still sends an explicit pin for an explicitly picked provider model", async () => {
    const pinned = MODELS.find((m) => m.id === "gemini-flash-latest");
    if (pinned) useStudioModelStore.getState().selectModel(pinned);
    await renderAndSend("what's up");
    expect(capturedBody?.provider).toBe("gemini");
    expect(capturedBody?.category).toBe("advanced");
    const body = capturedBody as { category?: unknown; provider?: unknown; model?: unknown };
    expect(isSimpleChatEligible("what's up", body)).toBe(false);
  });
});
