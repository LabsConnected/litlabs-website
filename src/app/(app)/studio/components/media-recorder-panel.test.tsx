import "@testing-library/jest-dom";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import MediaRecorderPanel from "./MediaRecorderPanel";

/**
 * MediaRecorderPanel — Capture screen graceful failure.
 *
 * Live evidence (2026-12-05, Android in-app browser): choosing
 * "Capture screen" surfaced the raw toast error
 * "navigator.mediaDevices.getDisplayMedia is not a function" —
 * mobile browsers and in-app WebViews do not provide
 * getDisplayMedia. The panel must explain that in words the user
 * can act on, and must keep working where the API exists.
 */

const originalMediaDevices = navigator.mediaDevices;

function setMediaDevices(value: unknown) {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

afterEach(() => {
  setMediaDevices(originalMediaDevices);
  vi.unstubAllGlobals();
});

describe("MediaRecorderPanel — screen capture availability", () => {
  it("fails gracefully with a user-facing explanation when getDisplayMedia does not exist", async () => {
    // Android WebView shape: mediaDevices exists (or not) but
    // getDisplayMedia is absent.
    setMediaDevices({ getUserMedia: vi.fn() });

    render(
      <MediaRecorderPanel mode="screen" onClose={vi.fn()} onComplete={vi.fn()} />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Screen capture isn't available in this browser or app/),
      ).toBeInTheDocument();
    });
    // The raw engine error must never be the user-facing text.
    expect(screen.queryByText(/is not a function/)).not.toBeInTheDocument();
    expect(screen.getByTestId("media-recorder-panel")).toBeInTheDocument();
  });

  it("fails gracefully when navigator.mediaDevices is missing entirely", async () => {
    setMediaDevices(undefined);

    render(
      <MediaRecorderPanel mode="screen" onClose={vi.fn()} onComplete={vi.fn()} />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Screen capture isn't available in this browser or app/),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/is not a function/)).not.toBeInTheDocument();
  });

  it("uses getDisplayMedia and starts recording where the API exists", async () => {
    const fakeTrack = {
      stop: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const fakeStream = {
      getTracks: () => [fakeTrack],
      getVideoTracks: () => [fakeTrack],
    };
    const getDisplayMedia = vi.fn(async () => fakeStream);
    setMediaDevices({ getDisplayMedia, getUserMedia: vi.fn() });
    // jsdom's play() returns undefined; real browsers return a
    // Promise, which the panel chains .catch() onto.
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

    class FakeMediaRecorder {
      static isTypeSupported = () => false;
      state = "inactive";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor(public stream: unknown, public opts?: unknown) {}
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    const onComplete = vi.fn();
    render(
      <MediaRecorderPanel mode="screen" onClose={vi.fn()} onComplete={onComplete} />,
    );

    await waitFor(() => {
      expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByText(/REC/)).toBeInTheDocument();
    });
    expect(
      screen.queryByText(/Screen capture isn't available/),
    ).not.toBeInTheDocument();
  });
});
