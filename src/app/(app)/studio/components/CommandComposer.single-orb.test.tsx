import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Single voice surface guarantee. Originally the double-orb defect
 * (Larry 2026-12-18: TWO orb elements on screen at once): surface
 * visibility lived in per-composer useState while the composer tree
 * is threaded through several host surfaces, so two mounted
 * composers could each show a surface. The shared orb-surface store
 * (one page-wide value + render ownership: only the first mounted
 * composer renders the surface) fixed that.
 *
 * Larry 2026-12-31 replaced the orb/panel/mini with the roots
 * voice bar: NO <litt-voice-orb> ever, no popup, no mini. The
 * invariant carries over: exactly ONE roots waveform at every step
 * — closed (the owner composer's button), open (the one VoiceBar,
 * button fallen back to its glyph), toggled from the second
 * composer, and after End (the button waveform again). This test
 * mounts two composer instances together, the exact configuration
 * the original defect needed. (Filename kept from the orb era.)
 */

// jsdom has no ResizeObserver; voice surfaces may construct one.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;

const voice = vi.hoisted(() => ({
  voiceState: "idle" as string,
  conversationMode: false,
}));

vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: voice.voiceState,
    voiceOutputState: "idle",
    isMuted: false,
    startVoice: vi.fn(),
    stopVoice: vi.fn(),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
    setOnTurn: vi.fn(),
    speakText: vi.fn(),
    stopSpeaking: vi.fn(),
    ttsEnabled: true,
    toggleTts: vi.fn(),
    autoSendEnabled: false,
    toggleAutoSend: vi.fn(),
    cancelRecording: vi.fn(),
    micLevel: 0,
    transcript: "",
    recordingSeconds: 0,
    errorMessage: null,
    voiceAvailable: true,
    conversationMode: voice.conversationMode,
    micStatus: null,
    exitConversation: vi.fn(),
    resumeConversation: vi.fn(),
    pauseConversation: vi.fn(),
    clearVoiceSelection: vi.fn(),
    setOnTranscriptComplete: vi.fn(),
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
import { resetOrbSurface } from "@/features/voice/lib/orb-surface-store";

function renderTwoComposers() {
  return render(
    <>
      <CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />
      <CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />
    </>,
  );
}

const orbElements = () => document.querySelectorAll("litt-voice-orb");
const waveforms = () => screen.queryAllByTestId("voice-roots-waveform");
const barButtons = () => screen.getAllByTestId("composer-voice-bar-button");

describe("CommandComposer — exactly one voice bar surface, ever, and no orb", () => {
  beforeEach(() => {
    voice.voiceState = "idle";
    voice.conversationMode = false;
    resetOrbSurface();
  });

  it("closed: the owner composer's button carries the ONE roots waveform; the other renders none", () => {
    renderTwoComposers();
    expect(orbElements()).toHaveLength(0);
    expect(waveforms()).toHaveLength(1);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    const buttons = barButtons();
    expect(buttons[0].querySelector('[data-testid="voice-roots-waveform"]')).not.toBeNull();
    expect(buttons[1].querySelector('[data-testid="voice-roots-waveform"]')).toBeNull();
  });

  it("open: ONE voice bar and ONE waveform — the button falls back to its glyph", () => {
    renderTwoComposers();
    fireEvent.click(barButtons()[0]);

    expect(screen.getAllByTestId("voice-bar")).toHaveLength(1);
    expect(screen.queryByTestId("voice-orb-panel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(orbElements()).toHaveLength(0);
    expect(waveforms()).toHaveLength(1);
    // The one waveform is in the bar, not in either composer button.
    expect(screen.getByTestId("voice-bar").querySelector('[data-testid="voice-roots-waveform"]')).not.toBeNull();
    for (const button of barButtons()) {
      expect(button.querySelector('[data-testid="voice-roots-waveform"]')).toBeNull();
    }
    // One Mute, one End.
    expect(screen.getAllByTestId("voice-bar-mute")).toHaveLength(1);
    expect(screen.getAllByTestId("voice-bar-end")).toHaveLength(1);
  });

  it("toggling the composer button collapses the bar — no mini orb, no panel", () => {
    renderTwoComposers();
    fireEvent.click(barButtons()[0]);
    expect(screen.getAllByTestId("voice-bar")).toHaveLength(1);

    fireEvent.click(barButtons()[0]);

    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-mini-bar")).not.toBeInTheDocument();
    expect(orbElements()).toHaveLength(0);
    expect(waveforms()).toHaveLength(1);
    expect(barButtons()[0].querySelector('[data-testid="voice-roots-waveform"]')).not.toBeNull();
  });

  it("toggling from the SECOND composer still yields one surface (shared store, single owner)", () => {
    renderTwoComposers();
    // Open from the second composer: the one bar renders (by the owner).
    fireEvent.click(barButtons()[1]);
    expect(screen.getAllByTestId("voice-bar")).toHaveLength(1);
    expect(waveforms()).toHaveLength(1);
    expect(orbElements()).toHaveLength(0);

    // Close from the second composer: still one shared surface.
    fireEvent.click(barButtons()[1]);
    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(waveforms()).toHaveLength(1);
    expect(barButtons()[0].querySelector('[data-testid="voice-roots-waveform"]')).not.toBeNull();
    expect(barButtons()[1].querySelector('[data-testid="voice-roots-waveform"]')).toBeNull();
  });

  it("ending the session returns to the ONE button waveform — never zero, never two", () => {
    renderTwoComposers();
    fireEvent.click(barButtons()[0]);
    expect(screen.getAllByTestId("voice-bar")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("voice-bar-end"));

    expect(screen.queryByTestId("voice-bar")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(orbElements()).toHaveLength(0);
    expect(waveforms()).toHaveLength(1);
    expect(barButtons()[0].querySelector('[data-testid="voice-roots-waveform"]')).not.toBeNull();
  });
});
