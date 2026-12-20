import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act, fireEvent, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Voice turn integrity at the composer (Larry, 2026-12-19): two spoken
 * turns each appeared TWICE as user messages in his thread, and the
 * red "AI provider couldn't complete this" banner from a failed turn
 * stayed pinned over the conversation through later successful turns.
 * Pinned here:
 *  1. The same spoken turn delivered twice sends exactly once — on
 *     both voice handlers (dictation/conversation and the turn
 *     handler the Inworld path dispatches through).
 *  2. A successful voice turn clears an earlier failure banner.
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

describe("CommandComposer — one spoken turn sends once; success clears the banner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voice.transcriptComplete = null;
    voice.onTurn = null;
  });

  it("dictation/conversation path: the same turn delivered twice sends exactly once", async () => {
    const onSend = vi.fn(async () => ({ accepted: true, persisted: true, reply: "Blue it is." }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    expect(voice.transcriptComplete).toBeTypeOf("function");

    await act(async () => {
      voice.transcriptComplete!("make the colors blue");
    });
    await act(async () => {
      voice.transcriptComplete!("make the colors blue");
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("make the colors blue");
  });

  it("turn-handler path: the same turn delivered twice sends exactly once", async () => {
    const onSend = vi.fn(async () => ({ accepted: true, persisted: true, reply: "Here you go." }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    expect(voice.onTurn).toBeTypeOf("function");

    await act(async () => {
      await voice.onTurn!("who made the website");
    });
    await act(async () => {
      await voice.onTurn!("who made the website");
    });

    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("a failed turn's banner is cleared by the next successful voice turn", async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ accepted: false, persisted: true, errorKind: "provider" as const })
      .mockResolvedValue({ accepted: true, persisted: true, reply: "Done." });
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("I'll see what all you can do");
    });
    const banner = screen.getByTestId("composer-send-error");
    expect(banner).toHaveTextContent(/AI provider couldn't complete this/);

    await act(async () => {
      voice.transcriptComplete!("now make the header bigger");
    });
    expect(screen.queryByTestId("composer-send-error")).toBeNull();
  });

  it("Retry resubmits the spoken turn even after a conversation-mode failure cleared the box", async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ accepted: false, persisted: true, errorKind: "provider" as const })
      .mockResolvedValue({ accepted: true, persisted: true, reply: "Done." });
    const onChange = vi.fn();
    render(<CommandComposer value="" onChange={onChange} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("hey what's up");
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("composer-send-error")).toHaveTextContent(/AI provider couldn't complete this/);

    const retry = screen.getByTestId("composer-status-retry");
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith("hey what's up", undefined);
    expect(screen.queryByTestId("composer-send-error")).toBeNull();
  });

  it("shows a conversation-level send error once in the composer header and dismisses it", () => {
    const onDismiss = vi.fn();
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        externalError="Could not reach the AI provider."
        onDismissExternalError={onDismiss}
      />,
    );
    const errors = screen.getAllByTestId("composer-send-error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toHaveTextContent(/Could not reach the AI provider/);
    fireEvent.click(screen.getByTestId("composer-status-dismiss"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("the turn-handler path also clears a stale banner on success", async () => {
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ accepted: false, persisted: true, errorKind: "provider" as const })
      .mockResolvedValue({ accepted: true, persisted: true, reply: "Done." });
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("I'll see what all you can do");
    });
    expect(screen.getByTestId("composer-send-error")).toBeTruthy();

    await act(async () => {
      await voice.onTurn!("and who built it");
    });
    expect(screen.queryByTestId("composer-send-error")).toBeNull();
  });
});
