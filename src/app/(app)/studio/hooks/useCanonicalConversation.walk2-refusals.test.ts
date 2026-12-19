import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import { HOST_EXECUTION_UNAVAILABLE_MESSAGE } from "@/lib/projects/runtime-state";
import { useCanonicalConversation } from "./useCanonicalConversation";

/**
 * Walk2 D2 + D5a (2026-12-19) — refusal truthfulness.
 *
 * D2: a build ask in the repo-backed home project on Larry's phone
 * returned the server's 409 TOOL_EXECUTION_UNAVAILABLE with the
 * plain sandbox explanation, and the phone showed only "We hit a
 * snag." The hook must carry the refusal CODE alongside the text so
 * the banner can apply the safe-refusal allowlist.
 *
 * D5a: the same walk produced a spurious "This conversation changed
 * elsewhere" alert after ordinary project switching. The 409 family
 * was flattened into one errorKind ("conflict"), and the composer
 * mapped every "conflict" to the changed-elsewhere line. The kinds
 * are now split: a project stop-and-ask is "project_decision", a
 * coded refusal is "refusal", and only an evidenced stale-revision
 * outcome stays "conflict".
 */

const navState = vi.hoisted(() => ({
  searchParams: new URLSearchParams("project=proj-home"),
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

type PostBehavior = (call: number) => Response;

describe("walk2 D2/D5a — refusal kinds and codes", () => {
  let postBehavior: PostBehavior;
  let postCalls: number;

  beforeEach(() => {
    postCalls = 0;
    postBehavior = () => jsonResponse({}, 500);
    navState.replaceCalls = [];
    navState.searchParams = new URLSearchParams("project=proj-home");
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
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST" && /\/api\/studio\/conversations\/[^/]+\/messages$/.test(url)) {
          postCalls += 1;
          return postBehavior(postCalls);
        }
        if (method === "GET" && url.startsWith("/api/studio/conversations?")) {
          return jsonResponse({
            conversations: [
              { id: "conv-home", projectId: "proj-home", title: "Home chat" },
            ],
          });
        }
        if (method === "GET" && /\/api\/studio\/conversations\/[^/]+\/messages/.test(url)) {
          return jsonResponse({ messages: [], revision: 5 });
        }
        if (url.startsWith("/api/project/resolve")) {
          return jsonResponse({
            restore: { projectId: "proj-home", conversationId: "conv-home", workspaceTool: null },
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

  async function renderAndSelect() {
    const rendered = renderHook(() =>
      useCanonicalConversation({ serverProjectId: "proj-home" }),
    );
    await settle();
    expect(useConversationStore.getState().selectedConversationId).toBe("conv-home");
    return rendered;
  }

  it("coded refusal: kind is 'refusal', the code rides along, and the plain detail is the sendError", async () => {
    postBehavior = () =>
      jsonResponse(
        {
          error: "Tool execution unavailable",
          detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
          code: "TOOL_EXECUTION_UNAVAILABLE",
        },
        409,
      );
    const { result } = await renderAndSelect();

    let sendResult: Awaited<ReturnType<typeof result.current.send>> | undefined;
    await act(async () => {
      sendResult = await result.current.send("build the home page");
    });

    expect(sendResult?.accepted).toBe(false);
    expect(sendResult?.errorKind).toBe("refusal");
    expect(result.current.sendErrorCode).toBe("TOOL_EXECUTION_UNAVAILABLE");
    expect(result.current.sendError).toContain("secure sandbox");
    expect(result.current.sendError).not.toContain("changed");
  });

  it("project stop-and-ask: kind is 'project_decision', the prompt is set, and no error line is raised", async () => {
    postBehavior = () =>
      jsonResponse(
        {
          error: "Project mismatch",
          code: "PROJECT_MISMATCH",
          detail: "This chat belongs to a different project.",
          conversationProject: { id: "proj-home", name: "Home" },
          viewedProject: { id: "proj-other", name: "Other" },
          targetProject: null,
        },
        409,
      );
    const { result } = await renderAndSelect();

    let sendResult: Awaited<ReturnType<typeof result.current.send>> | undefined;
    await act(async () => {
      sendResult = await result.current.send("build the home page");
    });

    expect(sendResult?.errorKind).toBe("project_decision");
    expect(result.current.projectDecisionPrompt).not.toBeNull();
    expect(result.current.sendError).toBeNull();
  });

  it("true stale revision on both attempts: kind stays 'conflict' with the changed-elsewhere text", async () => {
    postBehavior = () =>
      jsonResponse({ error: "Revision conflict: the conversation was updated" }, 409);
    const { result } = await renderAndSelect();

    let sendResult: Awaited<ReturnType<typeof result.current.send>> | undefined;
    await act(async () => {
      sendResult = await result.current.send("build the home page");
    });

    expect(postCalls).toBe(2);
    expect(sendResult?.errorKind).toBe("conflict");
    expect(result.current.sendError).toContain("updated by another session");
    expect(result.current.sendErrorCode).toBeNull();
  });

  it("a coded refusal on the retry is a refusal, not a conflict", async () => {
    postBehavior = (call) =>
      call === 1
        ? jsonResponse({ error: "Revision conflict: the conversation was updated" }, 409)
        : jsonResponse(
            {
              error: "Tool execution unavailable",
              detail: HOST_EXECUTION_UNAVAILABLE_MESSAGE,
              code: "TOOL_EXECUTION_UNAVAILABLE",
            },
            409,
          );
    const { result } = await renderAndSelect();

    let sendResult: Awaited<ReturnType<typeof result.current.send>> | undefined;
    await act(async () => {
      sendResult = await result.current.send("build the home page");
    });

    expect(postCalls).toBe(2);
    expect(sendResult?.errorKind).toBe("refusal");
    expect(result.current.sendErrorCode).toBe("TOOL_EXECUTION_UNAVAILABLE");
    expect(result.current.sendError).toContain("secure sandbox");
  });
});
