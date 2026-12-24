import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Expanded voice orb placement (Larry, 2026-12-24): the panel rises
 * upward out of the composer into the chat area, centered, orb
 * first with controls underneath, composer pinned at the bottom.
 * Just the orb — no voice preset options around it (presets live in
 * the voice settings sheet). Layout only; session handling and
 * controls unchanged.
 */

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;

const voice = vi.hoisted(() => ({ voiceState: "listening" as string }));

vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: voice.voiceState,
    voiceOutputState: "idle",
    isMuted: false,
    toggleMute: vi.fn(),
    ttsEnabled: true,
    toggleTts: vi.fn(),
    errorMessage: null,
    startVoice: vi.fn(),
    exitConversation: vi.fn(),
  }),
}));

import { VoiceOrbPanel } from "./VoiceOrbPanel";

describe("VoiceOrbPanel — expanded placement", () => {
  it("anchors above the composer, centered, rising into the chat area", () => {
    render(<VoiceOrbPanel onHide={vi.fn()} onClose={vi.fn()} />);
    const anchor = screen.getByTestId("voice-orb-panel-anchor");
    expect(anchor.className).toContain("absolute");
    expect(anchor.className).toContain("bottom-full");
    expect(anchor.className).toContain("justify-center");
    const panel = screen.getByTestId("voice-orb-panel");
    expect(panel.className).toContain("voice-orb-rise");
    expect(panel.className).toContain("items-center");
  });

  it("shows just the orb: no voice preset options, controls underneath", () => {
    render(<VoiceOrbPanel onHide={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByTestId("voice-orb-preset")).not.toBeInTheDocument();
    expect(document.querySelectorAll("litt-voice-orb")).toHaveLength(1);
    expect(screen.getByTestId("voice-orb-halo")).toBeInTheDocument();
    // Controls still present and wired (functionality unchanged).
    expect(screen.getByTestId("voice-orb-mute")).toBeInTheDocument();
    expect(screen.getByTestId("voice-orb-audio")).toBeInTheDocument();
    expect(screen.getByTestId("voice-orb-hide")).toBeInTheDocument();
    expect(screen.getByTestId("voice-orb-end")).toBeInTheDocument();
    expect(screen.getByTestId("voice-orb-status")).toHaveTextContent(/Listening/);
  });

  it("hide and end still fire their handlers", () => {
    const onHide = vi.fn();
    const onClose = vi.fn();
    render(<VoiceOrbPanel onHide={onHide} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("voice-orb-hide"));
    expect(onHide).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("voice-orb-end"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
