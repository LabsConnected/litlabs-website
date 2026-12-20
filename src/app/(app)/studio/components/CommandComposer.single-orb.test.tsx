import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Single-orb guarantee (double-orb defect, Larry 2026-12-18, live on
 * 22c74aa5: TWO orb elements on screen at once — one orange, one
 * green — "there's double somehow").
 *
 * Root cause: the orb's visibility lived in useState flags local to
 * each CommandComposer instance (orbUiOpen / orbHidden), and the
 * composer tree is threaded through several host surfaces (hybrid
 * shell chat column, entry skeleton, classic LiTTPanel, mobile
 * sheet). Nothing page-wide enforced "exactly one orb surface": two
 * mounted composer instances could each show an orb surface — the
 * full panel in one, the floating mini orb in the other — in
 * different session states and colors.
 *
 * The fix moves the surface into the shared orb-surface store: one
 * page-wide value (closed | panel | mini) plus render ownership —
 * only the first mounted composer renders the orb.
 *
 * Speaking button 2+4 (Larry, 2026-12-19) extends the invariant:
 * the owner composer's orb BUTTON now carries the real honeycomb
 * orb element while the surface is closed. Exactly one
 * <litt-voice-orb> exists at EVERY step — closed (the button orb),
 * open (the panel orb, button fallen back to its glyph), hidden
 * (the in-flow mini orb), and after End (the button orb again).
 * This test mounts the relevant surfaces TOGETHER (two composer
 * instances, the exact configuration the defect needs) and asserts
 * the count never leaves 1.
 */

// jsdom has no ResizeObserver; the orb element constructs one.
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

describe("CommandComposer — exactly one voice orb, ever", () => {
  beforeEach(() => {
    voice.voiceState = "idle";
    voice.conversationMode = false;
    resetOrbSurface();
  });

  it("closed: the owner composer's button carries the ONE orb; the other composer renders none", () => {
    renderTwoComposers();
    expect(orbElements()).toHaveLength(1);
    // The orb lives inside the first (owner) composer's orb button.
    const buttons = screen.getAllByTestId("composer-voice-orb");
    expect(buttons[0].querySelector("litt-voice-orb")).not.toBeNull();
    expect(buttons[1].querySelector("litt-voice-orb")).toBeNull();
  });

  it("open: ONE panel and ONE orb element — the button falls back to its glyph", () => {
    renderTwoComposers();
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[0]);

    expect(screen.getAllByTestId("voice-orb-panel")).toHaveLength(1);
    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(orbElements()).toHaveLength(1);
    const buttons = screen.getAllByTestId("composer-voice-orb");
    expect(buttons[0].querySelector("litt-voice-orb")).toBeNull();
  });

  it("hide collapses to ONE in-flow mini orb — the panel and mini never coexist", () => {
    renderTwoComposers();
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[0]);
    expect(orbElements()).toHaveLength(1);

    fireEvent.click(screen.getByTestId("voice-orb-hide"));

    expect(screen.queryByTestId("voice-orb-panel")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("voice-mini-orb")).toHaveLength(1);
    expect(orbElements()).toHaveLength(1);
  });

  it("toggling from the SECOND composer still yields one surface (shared store, single owner)", () => {
    renderTwoComposers();
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[0]);
    fireEvent.click(screen.getByTestId("voice-orb-hide"));
    expect(screen.getAllByTestId("voice-mini-orb")).toHaveLength(1);

    // The other composer's orb button restores the panel — through
    // the shared surface, rendered by the one owner.
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[1]);

    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("voice-orb-panel")).toHaveLength(1);
    expect(orbElements()).toHaveLength(1);
  });

  it("keeps the open voice orb compact and carries no preset picker (selection is in Settings → Voice)", () => {
    renderTwoComposers();
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[0]);
    const panel = screen.getByTestId("voice-orb-panel");
    const panelOrb = panel.querySelector("litt-voice-orb") as HTMLElement | null;
    expect(panelOrb).not.toBeNull();
    expect(panelOrb?.style.width).toBe("64px");
    expect(screen.queryAllByTestId("voice-orb-preset")).toHaveLength(0);
    expect(screen.queryAllByTestId("voice-preset-option")).toHaveLength(0);
    expect(screen.getByTestId("voice-orb-settings-link")).toHaveAttribute(
      "href",
      "/settings?section=voice-camera&returnTo=/studio",
    );
    // Ending returns the compact button orb (48px on the desktop tier;
    // 44px when the composer passes compact on the phone).
    fireEvent.click(screen.getByTestId("voice-orb-end"));
    const buttonOrb = screen.getAllByTestId("composer-voice-orb")[0].querySelector("litt-voice-orb") as HTMLElement | null;
    expect(buttonOrb?.style.width).toBe("48px");
  });

  it("ending the session returns to the ONE button orb — never zero, never two", () => {
    renderTwoComposers();
    fireEvent.click(screen.getAllByTestId("composer-voice-orb")[0]);
    expect(orbElements()).toHaveLength(1);

    fireEvent.click(screen.getByTestId("voice-orb-end"));

    expect(screen.queryByTestId("voice-orb-panel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("voice-mini-orb")).not.toBeInTheDocument();
    expect(orbElements()).toHaveLength(1);
    const buttons = screen.getAllByTestId("composer-voice-orb");
    expect(buttons[0].querySelector("litt-voice-orb")).not.toBeNull();
  });
});
