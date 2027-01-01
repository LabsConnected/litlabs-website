import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
const voice = vi.hoisted(() => ({ voiceState: "listening" as string, transcript: "hello litt" }));
vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: voice.voiceState, voiceOutputState: "idle", isMuted: false,
    toggleMute: vi.fn(), errorMessage: null, startVoice: vi.fn(),
    exitConversation: vi.fn(), interrupt: vi.fn(), transcript: voice.transcript, micLevel: 0.5,
  }),
}));
import { VoiceBar } from "./VoiceOrbPanel";
describe("VoiceBar — composer bar, no orb popup", () => {
  it("slim full-width in-flow bar, roots waveform, one mute one end, transcript", () => {
    render(<VoiceBar onClose={vi.fn()} />);
    const anchor = screen.getByTestId("voice-bar-anchor");
    expect(anchor.className).toContain("relative");
    expect(anchor.className).not.toContain("absolute");
    expect(screen.getByTestId("voice-bar").className).toContain("w-full");
    expect(screen.getByTestId("voice-roots-waveform")).toBeInTheDocument();
    expect(document.querySelectorAll("litt-voice-orb")).toHaveLength(0);
    expect(screen.getAllByTestId("voice-bar-mute")).toHaveLength(1);
    expect(screen.getAllByTestId("voice-bar-end")).toHaveLength(1);
    expect(screen.queryByTestId("voice-bar-hide")).not.toBeInTheDocument();
    expect(screen.getByTestId("voice-bar-status")).toHaveTextContent(/Listening/);
    expect(screen.getByTestId("voice-bar-transcript")).toHaveTextContent("hello litt");
  });
  it("end fires close", () => {
    const onClose = vi.fn(); render(<VoiceBar onClose={onClose} />);
    fireEvent.click(screen.getByTestId("voice-bar-end")); expect(onClose).toHaveBeenCalledTimes(1);
  });
  it("error state shows Error + Retry", () => {
    voice.voiceState = "error"; render(<VoiceBar onClose={vi.fn()} />);
    expect(screen.getByTestId("voice-bar-status")).toHaveTextContent(/Error/);
    expect(screen.getByTestId("voice-bar-retry")).toBeInTheDocument();
    voice.voiceState = "listening";
  });
});
