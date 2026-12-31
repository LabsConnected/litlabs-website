import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Staging 2026-12-29 persistence defect: reloading
 * /studio?agent=litt&conversation=<id>&tool=preview landed on the
 * fresh "What do you want to create?" / No project state — the
 * conversation was lost. The URL names no project (clean-start
 * chats mint their bound project server-side and the client never
 * pinned it), so the project-scoped conversation list could never
 * contain it and the loader dropped it silently. The loader must
 * resolve a URL-named conversation from the owner-scoped unscoped
 * list, select + load it, and pin its own project into the URL.
 */

const navState = vi.hoisted(() => ({
  searchParams: new URLSearchParams("agent=litt&conversation=conv-search&tool=preview"),
  replaceCalls: [] as string[],
}));

const authHolder = vi.hoisted(() => ({
  current: {
    userId: "user-1" as string | null,
    getToken: async () => "token-1",
    isLoaded: true,
    isSignedIn: true,
  },
}));

vi.mock("next/navigation", () => {
  const router = {
    replace: (url: string) => {
      navState.replaceCalls.push(url);
    },
    push: () => {},
    refresh: () => {},
    prefetch: () => {},
  };
  return {
    useRouter: () => router,
    usePathname: () => "/studio",
    useSearchParams: () => navState.searchParams,
  };
});

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => authHolder.current,
}));

vi.mock("./useConnectionSummary", () => {
  const value = {
    capabilities: {
      repository: "none",
      repositoryName: null,
      repositoryIndexed: false,
      projectId: null,
      projectName: null,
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

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const ALL_CONVERSATIONS = [
  { id: "conv-search", projectId: "proj-chat", title: "Best Buy hours" },
  { id: "conv-other", projectId: "proj-other", title: "Other project chat" },
];

describe("URL conversation restore without a project in the URL", () => {
  let messageFetches: string[];
  let listFetches: string[];

  beforeEach(() => {
    messageFetches = [];
    listFetches = [];
    navState.replaceCalls = [];
    navState.searchParams = new URLSearchParams(
      "agent=litt&conversation=conv-search&tool=preview",
    );
    authHolder.current = {
      userId: "user-1",
      getToken: async () => "token-1",
      isLoaded: true,
      isSignedIn: true,
    };
    window.sessionStorage.clear();
    useConversationStore.getState().resetForProject();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/project/resolve")) {
          return jsonResponse({ restore: null });
        }
        if (url === "/api/studio/conversations") {
          listFetches.push(url);
          return jsonResponse({ conversations: ALL_CONVERSATIONS });
        }
        if (url.startsWith("/api/studio/conversations?")) {
          listFetches.push(url);
          const projectId = new URLSearchParams(url.split("?")[1]).get("projectId");
          return jsonResponse({
            conversations: ALL_CONVERSATIONS.filter((c) => c.projectId === projectId),
          });
        }
        const messagesMatch = url.match(/^\/api\/studio\/conversations\/([^/]+)\/messages/);
        if (messagesMatch) {
          messageFetches.push(messagesMatch[1]);
          return jsonResponse({
            messages: [
              {
                id: "msg-1",
                conversationId: messagesMatch[1],
                role: "user",
                content: "when does Best Buy open tomorrow",
                status: "complete",
                createdAt: "2026-12-29T15:00:00.000Z",
              },
            ],
            revision: 3,
          });
        }
        return jsonResponse({});
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useConversationStore.getState().resetForProject();
  });

  async function settle() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("restores the conversation and pins its project when no project resolves", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-search");
    expect(messageFetches).toContain("conv-search");
    const messages =
      useConversationStore.getState().messagesByConversationId["conv-search"] ?? [];
    expect(messages.length).toBe(1);
    // The conversation's own project is pinned so the Board/tool
    // bind to it, and the tool param survives the pin.
    expect(
      navState.replaceCalls.some(
        (url) =>
          url.includes("project=proj-chat") &&
          url.includes("conversation=conv-search") &&
          url.includes("tool=preview"),
      ),
    ).toBe(true);
    // The sidebar list is scoped to the restored project, not every
    // conversation the unscoped fetch returned.
    expect(
      useConversationStore.getState().conversations.map((c) => c.id),
    ).toEqual(["conv-search"]);
  });

  it("restores over a capabilities-fallback project that does not own the conversation", async () => {
    renderHook(() => useCanonicalConversation({ serverProjectId: "proj-other" }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBe("conv-search");
    expect(messageFetches).toContain("conv-search");
    expect(
      navState.replaceCalls.some((url) => url.includes("project=proj-chat")),
    ).toBe(true);
  });

  it("selects nothing when the URL conversation does not exist for this owner", async () => {
    navState.searchParams = new URLSearchParams("agent=litt&conversation=conv-gone");
    renderHook(() => useCanonicalConversation({ serverProjectId: null }));
    await settle();

    expect(useConversationStore.getState().selectedConversationId).toBeNull();
    expect(messageFetches).toEqual([]);
  });
});
