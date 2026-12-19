import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, act } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Provider-error grace for voice conversations (Larry, 2026-12-18
 * 23:11 ET): a spoken turn died on "The AI provider couldn't
 * complete this", the banner sat over the orb panel, and the
 * conversation was torn down around it — "keeps glitching and
 * stopping on me". A provider/network failure is a bad TURN, not a
 * dead session: the failure is surfaced once, spoken once, and the
 * session returns to listening (speakText reopens the mic when it
 * ends). Session-class failures (auth) keep the old exit behavior.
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

import CommandComposer, {
  isRecoverableVoiceTurnFailure,
  VOICE_TURN_FAILURE_LINE,
} from "./CommandComposer";

describe("isRecoverableVoiceTurnFailure", () => {
  it("covers provider and network failures only", () => {
    expect(isRecoverableVoiceTurnFailure("provider")).toBe(true);
    expect(isRecoverableVoiceTurnFailure("network")).toBe(true);
    expect(isRecoverableVoiceTurnFailure("auth")).toBe(false);
    expect(isRecoverableVoiceTurnFailure("validation")).toBe(false);
    expect(isRecoverableVoiceTurnFailure("conflict")).toBe(false);
    expect(isRecoverableVoiceTurnFailure(undefined)).toBe(false);
  });
});

describe("CommandComposer — provider-error turn in a voice conversation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voice.transcriptComplete = null;
    voice.onTurn = null;
  });

  it("dictation path: the session survives — failure spoken once, conversation NOT exited", async () => {
    const onSend = vi.fn(async () => ({ accepted: false, persisted: true, errorKind: "provider" as const }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    expect(voice.transcriptComplete).toBeTypeOf("function");

    await act(async () => {
      voice.transcriptComplete!("I'll see what all you can do");
    });

    expect(onSend).toHaveBeenCalledWith("I'll see what all you can do");
    expect(voice.exitConversation).not.toHaveBeenCalled();
    expect(voice.speakText).toHaveBeenCalledTimes(1);
    expect(voice.speakText).toHaveBeenCalledWith(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
  });

  it("dictation path: an auth failure still ends the conversation (old behavior)", async () => {
    const onSend = vi.fn(async () => ({ accepted: false, persisted: true, errorKind: "auth" as const }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      voice.transcriptComplete!("hello litt");
    });

    expect(voice.exitConversation).toHaveBeenCalledTimes(1);
    expect(voice.speakText).not.toHaveBeenCalledWith(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
  });

  it("turn-handler path: a provider failure is spoken once so the mic reopens", async () => {
    const onSend = vi.fn(async () => ({ accepted: false, persisted: true, errorKind: "provider" as const }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    expect(voice.onTurn).toBeTypeOf("function");

    await act(async () => {
      await voice.onTurn!("what all can you do");
    });

    expect(voice.speakText).toHaveBeenCalledTimes(1);
    expect(voice.speakText).toHaveBeenCalledWith(VOICE_TURN_FAILURE_LINE, { voiceTurn: true });
  });

  it("turn-handler path: a successful reply is spoken as before (no failure line)", async () => {
    const onSend = vi.fn(async () => ({ accepted: true, persisted: true, reply: "Here is what I can do." }));
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);

    await act(async () => {
      await voice.onTurn!("what all can you do");
    });

    expect(voice.speakText).toHaveBeenCalledTimes(1);
    expect(voice.speakText).toHaveBeenCalledWith("Here is what I can do.", { voiceTurn: true });
  });
});
