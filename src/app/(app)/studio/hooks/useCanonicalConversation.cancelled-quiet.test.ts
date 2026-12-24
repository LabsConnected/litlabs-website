import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import type { Conversation, ConversationMessage } from "@/lib/studio/types";
import type { SendResult } from "./useCanonicalConversation";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Deliberate Stop settles quietly (Larry's live voice test,
 * 2026-12-23): a cancelled turn showed "Cancelled." in the
 * transcript AND raised the top error banner — flattened on mobile
 * to "We hit a snag, try again. Refresh session" — while the voice
 * session was still alive and listening. A user-initiated stop is
 * not an error: no sendError, no banner. A genuine failure keeps
 * its banner (control below).
 */

vi.mock("next/navigation", () => {
  const router = { replace: () => {}, push: () => {}, refresh: () => {}, prefetch: () => {} };
  const searchParams = new URLSearchParams();
  return {
    useRouter: () => router,
    usePathname: () => "/studio",
    useSearchParams: () => searchParams,
  };
});

const mockClerkAuth = vi.hoisted(() => ({
  userId: "user-1",
  getToken: async () => null,
  isLoaded: true,
  isSignedIn: true,
}));

vi.mock("@/hooks/useClerkAuth", () => {
  return { useClerkAuth: () => mockClerkAuth };
});

vi.mock("./useAssetsRefresh", () => ({
  notifyAssetsChanged: vi.fn(),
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

const CONVERSATION: Conversation = {
  id: "conv-1",
  ownerId: "user-1",
  projectId: "proj-1",
  title: "Test",
  agentSlug: "litt",
  revision: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  archivedAt: null,
} as unknown as Conversation;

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
} as ConversationMessage);

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function stubDoneStream(assistantStatus: string, assistantContent: string) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
      const clientRequestId = (JSON.parse(String(init?.body)) as { clientRequestId: string }).clientRequestId;
      const events = [
        {
          type: "done",
          userMessage: makeMsg({ id: "user-1", role: "user", clientRequestId, content: "okay can you read everything to me" }),
          assistantMessage: makeMsg({
            id: "asst-1",
            role: "assistant",
            parentMessageId: "user-1",
            status: assistantStatus as ConversationMessage["status"],
            content: assistantContent,
          }),
          revision: 2,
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
}

async function renderAndSend(text: string) {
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

describe("deliberate Stop settles quietly — no snag banner", () => {
  beforeEach(() => {
    useConversationStore.getState().resetForProject();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  it("a cancelled done settlement raises no sendError", async () => {
    stubDoneStream("cancelled", "Cancelled.");
    const { result, sendResult } = await renderAndSend("okay can you read everything to me");
    expect(sendResult?.errorKind).toBe("cancelled");
    expect(result.current.sendError).toBeNull();
    const msgs = useConversationStore.getState().messagesByConversationId["conv-1"] ?? [];
    expect(msgs.some((m) => m.status === "cancelled")).toBe(true);
  });

  it("claim 7: a timeout settlement with partial text raises no snag banner", async () => {
    stubDoneStream(
      "failed",
      "Here is part of the answer\n\nI could not get an answer that time — nothing came back. Say it again or tap Retry and I will run it again.",
    );
    const { result, sendResult } = await renderAndSend("tell me a story");
    expect(sendResult?.errorKind).toBe("provider");
    expect(result.current.sendError).toBeNull();
  });

  it("control: a timeout settlement without partial text raises no banner", async () => {
    stubDoneStream(
      "failed",
      "I could not get an answer that time — nothing came back. Say it again or tap Retry and I will run it again.",
    );
    const { result } = await renderAndSend("tell me a story");
    expect(result.current.sendError).toBeNull();
  });

  it("control: a genuine failed settlement still raises the banner", async () => {
    stubDoneStream("failed", "The provider failed to answer.");
    const { result, sendResult } = await renderAndSend("build me a page");
    expect(sendResult?.errorKind).toBe("provider");
    expect(result.current.sendError).toContain("provider failed");
  });
});
