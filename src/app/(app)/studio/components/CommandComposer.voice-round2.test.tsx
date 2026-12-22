import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Voice round 2 (Larry's Dec 21 retest of the shipped voice package):
 *  1. A voice turn that paused for approval resolved its send at the
 *     PAUSE — when the resumed run settled, its real reply (here the
 *     denial closing) was never spoken and the conversation never
 *     resumed. The composer now arms a one-shot watch on the paused
 *     message: settlement speaks the final content once and resumes
 *     the loop.
 *  2. A voice turn that settled "Cancelled." tore the conversation
 *     down: panel closed, red snag banner, and the dictated words
 *     restored into the composer — so a re-send duplicated the turn.
 *     A cancellation is not a failure: no exit, no banner, no text
 *     restore; the session returns to listening.
 */

const voice = vi.hoisted(() => ({
  speakText: vi.fn(() => Promise.resolve()),
  exitConversation: vi.fn(),
  resumeConversation: vi.fn(),
  pauseConversation: vi.fn(),
  transcriptComplete: null as ((text: string) => void) | null,
  onTurn: null as ((text: string) => unknown) | null,
}));

vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: "listening",
    voiceOutputState: "idle",
    isMuted: false,
    startVoice: vi.fn(),
    stopVoice: vi.fn(),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
    setOnTurn: (cb: (text: string) => unknown) => { voice.onTurn = cb; },
    speakText: voice.speakText,
    stopSpeaking: vi.fn(),
    ttsEnabled: true,
    toggleTts: vi.fn(),
    autoSendEnabled: true,
    toggleAutoSend: vi.fn(),
    cancelRecording: vi.fn(),
    micLevel: 0,
    transcript: "",
    recordingSeconds: 0,
    errorMessage: null,
    voiceAvailable: true,
    setOnTranscriptComplete: (cb: ((text: string) => void) | null) => { voice.transcriptComplete = cb; },
    conversationMode: true,
    micStatus: null,
    exitConversation: voice.exitConversation,
    resumeConversation: voice.resumeConversation,
    pauseConversation: voice.pauseConversation,
    clearVoiceSelection: vi.fn(),
  }),
  VoiceSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    theme: "dark",
    resolvedColors: { accentColor: "#a8ff2f", textColor: "#fff", textMuted: "#888" },
    layoutStyle: "compact",
  }),
}));

vi.mock("@/features/voice/store/useVoiceStore", () => ({
  useVoiceStore: () => ({ setActiveAgent: vi.fn() }),
}));

import CommandComposer from "./CommandComposer";
import { useConversationStore, type ChatMessage } from "../stores/useConversationStore";

const CONVERSATION_ID = "conv-round2";

function assistantMessage(patch: Partial<ChatMessage>): ChatMessage {
  return {
    id: "m-assistant-1",
    role: "assistant",
    content: "",
    agentSlug: "litt",
    agentMode: "standard",
    status: "awaiting_approval",
    createdAt: new Date().toISOString(),
    parentMessageId: null,
    regenerationOfMessageId: null,
    ...patch,
  };
}

describe("CommandComposer — voice round 2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voice.transcriptComplete = null;
    voice.onTurn = null;
    useConversationStore.setState({
      selectedConversationId: CONVERSATION_ID,
      messagesByConversationId: {},
    });
  });

  it("a cancelled voice turn keeps the conversation: no exit, no banner, no text restore, listening resumes", async () => {
    const onChange = vi.fn();
    const onSend = vi.fn(async () => ({
      accepted: false,
      persisted: true,
      errorKind: "cancelled" as const,
    }));
    render(<CommandComposer value="" onChange={onChange} onSend={onSend} busy={false} />);
    expect(voice.transcriptComplete).toBeTypeOf("function");

    await act(async () => {
      voice.transcriptComplete!("tell me a story of something cool");
    });

    expect(voice.exitConversation).not.toHaveBeenCalled();
    expect(screen.queryByTestId("composer-send-error")).toBeNull();
    expect(voice.resumeConversation).toHaveBeenCalledTimes(1);
    expect(voice.speakText).not.toHaveBeenCalled();
    // The dictated words landed in the box exactly once (the initial
    // landing). The old hard-failure branch restored them a second
    // time after the send settled — the duplicate-send trap.
    const landings = onChange.mock.calls.filter(
      (call) => call[0] === "tell me a story of something cool",
    );
    expect(landings).toHaveLength(1);
  });

  it("a cancelled turn on the turn-handler path also resumes listening instead of dying silently", async () => {
    const onSend = vi.fn(async () => ({
      accepted: false,
      persisted: true,
      errorKind: "cancelled" as const,
    }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    expect(voice.onTurn).toBeTypeOf("function");

    await act(async () => {
      await voice.onTurn!("tell me a story of something cool");
    });

    expect(voice.resumeConversation).toHaveBeenCalledTimes(1);
    expect(voice.exitConversation).not.toHaveBeenCalled();
    expect(voice.speakText).not.toHaveBeenCalled();
  });

  it("an approval-paused voice turn speaks the resumed run's final reply and resumes the loop", async () => {
    const denialText =
      "Declined — the gated action (site.compose) was not performed. Nothing was changed in this run.";
    const onSend = vi.fn(async () => ({
      accepted: true,
      persisted: true,
      reply: "I need your approval before I build that.",
      pendingApproval: {
        toolId: "site.compose",
        reason: "Build the site",
        pausedRunId: "run-42",
      },
    }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("build me a dog grooming site");
    });
    // The pause line was spoken and the loop paused for the decision.
    expect(voice.pauseConversation).toHaveBeenCalledTimes(1);
    expect(voice.speakText).toHaveBeenCalledTimes(1);
    expect(voice.speakText).toHaveBeenCalledWith(
      "I need your approval before I build that.",
      { voiceTurn: true },
    );

    // The paused message appears in the transcript store…
    act(() => {
      useConversationStore.setState({
        messagesByConversationId: {
          [CONVERSATION_ID]: [
            assistantMessage({
              content: "I need your approval before I build that.",
              pendingApproval: {
                toolId: "site.compose",
                reason: "Build the site",
                pausedRunId: "run-42",
              },
            }),
          ],
        },
      });
    });
    expect(voice.speakText).toHaveBeenCalledTimes(1);

    // …and settles with the denial closing. That final text is
    // spoken, once, and the conversation resumes.
    act(() => {
      useConversationStore.setState({
        messagesByConversationId: {
          [CONVERSATION_ID]: [
            assistantMessage({
              status: "completed",
              content: denialText,
              pendingApproval: null,
            }),
          ],
        },
      });
    });
    expect(voice.speakText).toHaveBeenCalledTimes(2);
    expect(voice.speakText).toHaveBeenLastCalledWith(denialText, { voiceTurn: true });
    expect(voice.resumeConversation).toHaveBeenCalledTimes(1);
  });

  it("settlement arriving as a gate-less loadMessages replacement still speaks (Greptile P1 ordering)", async () => {
    // The ordering Greptile flagged on PR #1361, reproduced faithfully:
    // in production the paused message is placed in the store by the
    // send paths BEFORE onSend returns pendingApproval — it is not
    // emitted as a store update after arming. The approval click path
    // then writes only to the execution store, and settlement arrives
    // via loadMessages: a wholesale replacement whose mapped messages
    // carry NO pendingApproval field at all (toChatMessage drops it).
    // If the watch has not bound the message id by then, its by-gate
    // search finds nothing and the reply is never spoken.
    const denialText =
      "Declined — the gated action (site.compose) was not performed. Nothing was changed in this run.";
    const onSend = vi.fn(async () => ({
      accepted: true,
      persisted: true,
      reply: "I need your approval before I build that.",
      pendingApproval: {
        toolId: "site.compose",
        reason: "Build the site",
        pausedRunId: "run-44",
      },
    }));
    // The paused message is already in the store before the turn is
    // even sent — the production arm-time state.
    useConversationStore.setState({
      messagesByConversationId: {
        [CONVERSATION_ID]: [
          assistantMessage({
            content: "I need your approval before I build that.",
            pendingApproval: {
              toolId: "site.compose",
              reason: "Build the site",
              pausedRunId: "run-44",
            },
          }),
        ],
      },
    });
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("build me a dog grooming site");
    });
    expect(voice.speakText).toHaveBeenCalledTimes(1);

    // The NEXT conversation-store update is the settlement itself, in
    // loadMessages shape: same server id, terminal status, final
    // content — and no pendingApproval field whatsoever. No
    // intermediate update ever re-emits the paused snapshot.
    act(() => {
      useConversationStore.setState({
        messagesByConversationId: {
          [CONVERSATION_ID]: [
            assistantMessage({
              status: "completed",
              content: denialText,
            }),
          ],
        },
      });
    });
    expect(voice.speakText).toHaveBeenCalledTimes(2);
    expect(voice.speakText).toHaveBeenLastCalledWith(denialText, { voiceTurn: true });
    expect(voice.resumeConversation).toHaveBeenCalledTimes(1);
  });

  it("the approval watch stays silent if the conversation was switched away", async () => {
    const onSend = vi.fn(async () => ({
      accepted: true,
      persisted: true,
      reply: "I need your approval before I build that.",
      pendingApproval: {
        toolId: "site.compose",
        reason: "Build the site",
        pausedRunId: "run-43",
      },
    }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("build me a dog grooming site");
    });
    expect(voice.speakText).toHaveBeenCalledTimes(1);

    // Larry moved to another conversation before deciding; the
    // settlement over there must not speak into this one.
    act(() => {
      useConversationStore.setState({
        selectedConversationId: "some-other-conversation",
        messagesByConversationId: {
          [CONVERSATION_ID]: [
            assistantMessage({
              status: "completed",
              content: "Done — the site is built.",
              pendingApproval: null,
            }),
          ],
        },
      });
    });
    expect(voice.speakText).toHaveBeenCalledTimes(1);
    expect(voice.resumeConversation).not.toHaveBeenCalled();
  });
});
