import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import StudioWelcome from "./StudioWelcome";
import { useWelcomeOrbMounted } from "@/features/voice/lib/orb-element-claim";

// jsdom has no ResizeObserver; voice surfaces may construct one.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;

vi.mock("@clerk/nextjs", () => ({
  useUser: () => ({
    user: {
      firstName: "Larry",
      fullName: "Larry Bol",
      username: null,
      imageUrl: null,
    },
  }),
}));

function OrbClaimProbe() {
  const claimed = useWelcomeOrbMounted();
  return <span data-testid="orb-claim">{claimed ? "claimed" : "free"}</span>;
}

describe("StudioWelcome — layout order §4 (Larry, 2026-12-18)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, json: async () => null }));
  });

  it("greets by preferred name, asks the settled question, and carries ONE roots waveform, no orb", () => {
    render(<StudioWelcome onQuickAction={vi.fn()} onJustChat={vi.fn()} />);
    expect(screen.getByText("What do you want to create?")).toBeTruthy();
    expect(screen.getByText(/Hi, Larry/)).toBeTruthy();
    // Hero chips: two-column grid (prototype, 2026-12-29).
    expect(screen.getByTestId("studio-welcome-hero-chips").className).toContain("grid-cols-2");
    // Larry 2026-12-31: roots waveform replaces the orb everywhere.
    expect(screen.getAllByTestId("voice-roots-waveform")).toHaveLength(1);
    expect(document.querySelectorAll("litt-voice-orb")).toHaveLength(0);
  });

  it("claims the page's one voice surface while mounted and releases it on unmount", () => {
    const { unmount } = render(
      <>
        <StudioWelcome onQuickAction={vi.fn()} onJustChat={vi.fn()} />
        <OrbClaimProbe />
      </>,
    );
    expect(screen.getByTestId("orb-claim").textContent).toBe("claimed");
    unmount();
    // After unmount the claim is released (probe unmounted too, so
    // assert through a fresh probe render).
    render(<OrbClaimProbe />);
    expect(screen.getByTestId("orb-claim").textContent).toBe("free");
  });

  it("quick actions ride the first-mission paths; Just Chat dismisses", () => {
    const onQuickAction = vi.fn();
    const onJustChat = vi.fn();
    render(<StudioWelcome onQuickAction={onQuickAction} onJustChat={onJustChat} />);
    fireEvent.click(screen.getByTestId("studio-welcome-action-website"));
    expect(onQuickAction).toHaveBeenCalledWith("start_website");
    fireEvent.click(screen.getByTestId("studio-welcome-action-app"));
    expect(onQuickAction).toHaveBeenCalledWith("start_app");
    fireEvent.click(screen.getByTestId("studio-welcome-action-just-chat"));
    expect(onJustChat).toHaveBeenCalledTimes(1);
  });

  it("the approved-redesign hero (piece 5) adds Video/Audio/Image, wired to the real Create tools", () => {
    const onQuickAction = vi.fn();
    render(<StudioWelcome onQuickAction={onQuickAction} onJustChat={vi.fn()} />);
    fireEvent.click(screen.getByTestId("studio-welcome-action-video"));
    expect(onQuickAction).toHaveBeenCalledWith("start_video");
    fireEvent.click(screen.getByTestId("studio-welcome-action-audio"));
    expect(onQuickAction).toHaveBeenCalledWith("start_audio");
    fireEvent.click(screen.getByTestId("studio-welcome-action-image"));
    expect(onQuickAction).toHaveBeenCalledWith("start_image");
  });

  it("Continue Last Project appears only when a last project exists, and links to it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          restore: {
            projectId: "proj-9",
            projectName: "Sudsy Paws of Spring Lake",
            conversationId: "conv-9",
            workspaceTool: null,
          },
        }),
      }),
    );
    render(<StudioWelcome onQuickAction={vi.fn()} onJustChat={vi.fn()} />);
    const link = await waitFor(() => screen.getByTestId("studio-welcome-continue-last"));
    expect(link.textContent).toContain("Sudsy Paws of Spring Lake");
    expect(link).toHaveAttribute("href", "/studio?project=proj-9&conversation=conv-9");
  });

  it("no Continue button when there is no last project", async () => {
    render(<StudioWelcome onQuickAction={vi.fn()} onJustChat={vi.fn()} />);
    // Give the resolve fetch a tick to settle (it 404s in this stub).
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByTestId("studio-welcome-continue-last")).toBeNull();
  });
});
