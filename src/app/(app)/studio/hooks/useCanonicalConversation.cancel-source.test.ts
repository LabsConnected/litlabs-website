import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useConversationStore } from "../stores/useConversationStore";
import { useExecutionStore } from "../stores/useExecutionStore";
import { useCanonicalConversation } from "./useCanonicalConversation";
import {
  setVoiceSessionLiveForCancelGuard,
  resetVoiceCancelGuardForTests,
  type ConversationCancelSource,
} from "../lib/voice-cancel-guard";

/**
 * Cancel-source tagging + voice cancel guard (voice round 3, Dec 22).
 *
 * Every cancel() invocation now carries the source of the control that
 * invoked it in the cancel POST body, and while a voice session is
 * live an untagged/programmatic cancel is refused outright — it must
 * not POST to the cancel endpoint and must not abort the in-flight
 * send. Deliberate Stop sources keep working in both modes.
 *
 * Harness mirrors useCanonicalConversation.test.ts: a send whose
 * messages POST hangs until the test resolves it, and a cancel POST
 * spy that records the exact bodies it receives.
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

interface HangingSend {
  result: ReturnType<typeof renderHook<ReturnType<typeof useCanonicalConversation>, { id: string }>>["result"];
  sendPromise: Promise<unknown>;
  cancelBodies: Array<Record<string, unknown>>;
  sendSignal: () => AbortSignal | null | undefined;
  finishSend: () => Promise<void>;
  finishCancel: () => void;
}

async function startHangingSend(): Promise<HangingSend> {
  let resolveMessages!: (value: Response) => void;
  const messagesResponse = new Promise<Response>((resolve) => { resolveMessages = resolve; });
  let resolveCancel!: (value: Response) => void;
  const cancelResponse = new Promise<Response>((resolve) => { resolveCancel = resolve; });
  const cancelBodies: Array<Record<string, unknown>> = [];
  let signal: AbortSignal | null | undefined;

  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.includes("/conv-a/cancel")) {
      cancelBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return cancelResponse;
    }
    if (init?.method === "POST" && url.includes("/conv-a/messages")) {
      signal = init.signal;
      return messagesResponse;
    }
    if (url.includes("?projectId=project-a")) {
      return Response.json({ conversations: [{ id: "conv-a", projectId: "project-a", title: "A" }] });
    }
    return Response.json({ messages: [], revision: 1 });
  });
  void fetchSpy;

  const { result } = renderHook(
    ({ id }) => useCanonicalConversation({ serverProjectId: id }),
    { initialProps: { id: "project-a" } },
  );
  await waitFor(() =>
    expect(useConversationStore.getState().conversations.map(({ id }) => id)).toEqual(["conv-a"]),
  );
  act(() => useConversationStore.getState().selectConversation("conv-a"));
  let sendPromise!: Promise<unknown>;
  act(() => { sendPromise = result.current.send("Hello LiTT"); });
  await waitFor(() => expect(signal).toBeTruthy());

  return {
    result,
    sendPromise,
    cancelBodies,
    sendSignal: () => signal,
    finishCancel: () => resolveCancel(Response.json({ cancelled: true })),
    finishSend: async () => {
      resolveCancel(Response.json({ cancelled: true }));
      resolveMessages(Response.json({ error: "Fixture finished" }, { status: 500 }));
      await act(async () => { await sendPromise.catch(() => {}); });
    },
  };
}

describe("useCanonicalConversation cancel — source tagging and voice guard", () => {
  beforeEach(() => {
    act(() => {
      useConversationStore.getState().resetForProject();
      useExecutionStore.getState().reset();
    });
    resetVoiceCancelGuardForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    resetVoiceCancelGuardForTests();
    vi.restoreAllMocks();
  });

  it("tags the cancel POST with source 'untagged' when no source is given (backwards compatible)", async () => {
    const s = await startHangingSend();
    act(() => { s.result.current.cancel(); });
    await waitFor(() => expect(s.cancelBodies).toHaveLength(1));
    expect(s.cancelBodies[0].source).toBe("untagged");
    expect(typeof s.cancelBodies[0].clientRequestId).toBe("string");
    await s.finishSend();
  });

  it.each(["composer_stop", "status_header_stop", "operator_stop", "litt_live_stop"] as const)(
    "sends the deliberate source %s in the cancel POST body when no voice session is live",
    async (source) => {
      const s = await startHangingSend();
      act(() => { s.result.current.cancel(source); });
      await waitFor(() => expect(s.cancelBodies).toHaveLength(1));
      expect(s.cancelBodies[0].source).toBe(source);
      await s.finishSend();
    },
  );

  it("blocks an untagged cancel while a voice session is live: no POST, no abort", async () => {
    const s = await startHangingSend();
    setVoiceSessionLiveForCancelGuard(true);
    act(() => { s.result.current.cancel(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(s.cancelBodies).toHaveLength(0);
    expect(s.sendSignal()?.aborted).toBe(false);
    await s.finishSend();
  });

  it("blocks a programmatic cancel while a voice session is live", async () => {
    const s = await startHangingSend();
    setVoiceSessionLiveForCancelGuard(true);
    act(() => { s.result.current.cancel("programmatic:voice_watchdog" as ConversationCancelSource); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(s.cancelBodies).toHaveLength(0);
    expect(s.sendSignal()?.aborted).toBe(false);
    await s.finishSend();
  });

  it.each(["composer_stop", "status_header_stop", "operator_stop", "litt_live_stop"] as const)(
    "deliberate Stop source %s still cancels while a voice session is live",
    async (source) => {
      const s = await startHangingSend();
      setVoiceSessionLiveForCancelGuard(true);
      act(() => { s.result.current.cancel(source); });
      await waitFor(() => expect(s.cancelBodies).toHaveLength(1));
      expect(s.cancelBodies[0].source).toBe(source);
      await s.finishSend();
    },
  );
});
