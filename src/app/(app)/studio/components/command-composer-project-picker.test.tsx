import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

/**
 * Composer integration for "Choose project file": the attach menu
 * item must open the in-project picker (bound project's files, via
 * the ownership-verified workspace files API) — NOT the device file
 * input it silently fell back to before — and a pick must enter the
 * ordinary attachment pipeline, so sending carries the attachment's
 * uploaded URL in the same `images` contract an upload uses (the
 * vision/understanding wiring downstream of the messages route).
 */

const authedFetchMock = vi.fn();

vi.mock("@/lib/fetch-auth", () => ({
  useAuthedFetch: () => authedFetchMock,
}));

vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: "idle",
    voiceOutputState: "idle",
    isMuted: false,
    startVoice: vi.fn(),
    stopVoice: vi.fn(),
    interrupt: vi.fn(),
    toggleMute: vi.fn(),
    setOnTurn: vi.fn(),
    speakText: vi.fn(),
    stopSpeaking: vi.fn(),
    ttsEnabled: false,
    toggleTts: vi.fn(),
    autoSendEnabled: false,
    toggleAutoSend: vi.fn(),
    cancelRecording: vi.fn(),
    micLevel: 0,
    transcript: "",
    recordingSeconds: 0,
    errorMessage: null,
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

function jsonResponse(payload: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => payload };
}

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 9, 9]);

beforeEach(() => {
  vi.clearAllMocks();
  authedFetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      return Promise.resolve(
        jsonResponse({
          content: Buffer.from(PNG_BYTES).toString("base64"),
          encoding: "base64",
          size: PNG_BYTES.length,
        }),
      );
    }
    return Promise.resolve(
      jsonResponse({
        entries: [{ name: "hero.png", type: "file", size: PNG_BYTES.length }],
      }),
    );
  });
  // The attachment pipeline's upload endpoint (plain fetch).
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({ url: "https://storage.example.com/uploads/hero.png" }),
    ),
  );
  // jsdom has no object-URL implementation; the pipeline mints one
  // for image previews.
  URL.createObjectURL = vi.fn(() => "blob:preview-hero");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CommandComposer — Choose project file", () => {
  it("opens the project picker (not the device input) and sends the pick through the upload pipeline", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "ok" });
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
        projectId="proj-a"
        projectName="Benchmark Roofing"
      />,
    );

    // Open the attach menu and choose "Choose project file".
    fireEvent.click(screen.getByRole("button", { name: /attach files/i }));
    fireEvent.click(await screen.findByText("Choose project file"));

    // The picker opens on the bound project and lists its files.
    expect(await screen.findByTestId("project-file-picker")).toBeTruthy();
    expect(screen.getByTestId("project-file-picker-project")).toHaveTextContent(
      "Benchmark Roofing",
    );
    expect(authedFetchMock.mock.calls.map((c) => String(c[0]))).toContain(
      "/api/studio-projects/proj-a/files?path=.",
    );
    fireEvent.click(await screen.findByText("hero.png"));

    // The pick materialized as an attachment chip (upload pipeline ran).
    await waitFor(() =>
      expect(screen.getByText("hero.png")).toBeTruthy(),
    );
    expect(screen.queryByTestId("project-file-picker")).toBeNull();

    // Sending carries the attachment's durable URL exactly like an
    // upload — the `images` contract the vision wiring consumes.
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("", [
      "https://storage.example.com/uploads/hero.png",
    ]);
  });

  it("without a bound project the picker says so plainly instead of opening the device picker", async () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue({ accepted: true })}
        busy={false}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /attach files/i }));
    fireEvent.click(await screen.findByText("Choose project file"));
    expect(await screen.findByTestId("project-file-picker-no-project")).toHaveTextContent(
      "isn't tied to a project yet",
    );
    expect(authedFetchMock).not.toHaveBeenCalled();
  });
});
