import { act, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authState: { isLoaded: true, isSignedIn: true },
  composerOnPosted: null as ((post: unknown) => void) | null,
  prependSpy: vi.fn(),
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => mocks.authState,
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    // Mirrors the real ThemeContext value: the page passes
    // resolvedColors to LiTTAppShell and tokens to its own chrome.
    resolvedColors: {
      bgColor: "#0a0a12",
      textColor: "#e0e0ff",
      textMuted: "#8888aa",
      linkColor: "#7b61ff",
      headerColor: "#00f0ff",
      borderColor: "#2a2a45",
      accentColor: "#00f0ff",
      boxBg: "#151520",
      success: "#00ff41",
      warning: "#ffff00",
    },
    tokens: {
      background: "#0a0a12",
      surface: "#151520",
      surfaceElevated: "#1e1e2e",
      border: "#2a2a45",
      text: "#e0e0ff",
      textMuted: "#8888aa",
      textInverse: "#0a0a12",
      primary: "#00f0ff",
      secondary: "#7b61ff",
      success: "#00ff41",
      warning: "#ffff00",
      danger: "#ff5470",
      focus: "#00f0ff",
    },
  }),
}));

vi.mock("@/components/feed/Composer", () => ({
  Composer: (props: { onPosted: (post: unknown) => void }) => {
    mocks.composerOnPosted = props.onPosted;
    return <div data-testid="composer" />;
  },
}));

vi.mock("@/components/feed/Feed", () => ({
  // Emulates the real Feed's imperative prependPost handle so the page's
  // Composer → Feed wiring is testable at the page level.
  Feed: (props: {
    initialTab?: string;
    ref?: { current: { prependPost: (post: unknown) => void } | null };
  }) => {
    if (props.ref) {
      props.ref.current = { prependPost: mocks.prependSpy };
    }
    return <div data-testid="feed" data-initial-tab={props.initialTab} />;
  },
}));

vi.mock("@/components/SocialPageContent", () => ({
  default: () => <div data-testid="legacy-social-page-content" />,
}));

import DiscoverPage from "./page";
import { resetServerSessionProbeCache } from "@/hooks/useServerSessionCheck";

describe("DiscoverPage", () => {
  beforeEach(() => {
    mocks.authState.isLoaded = true;
    mocks.authState.isSignedIn = true;
    mocks.composerOnPosted = null;
    mocks.prependSpy.mockReset();
    vi.useRealTimers();
    // Walk2 D5c: the page verifies a client signed-out verdict
    // against the server session before rendering the public page.
    // Default the probe to "no server session" (the genuine
    // signed-out case); the server-signed-in case stubs its own.
    resetServerSessionProbeCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ signedIn: false }), { status: 401 }),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the composer and feed for signed-in users", () => {
    render(<DiscoverPage />);
    expect(screen.getByTestId("composer")).toBeInTheDocument();
    const feed = screen.getByTestId("feed");
    expect(feed).toBeInTheDocument();
    expect(feed).toHaveAttribute("data-initial-tab", "for-you");
  });

  it("does not render the legacy SocialPageContent", () => {
    render(<DiscoverPage />);
    expect(
      screen.queryByTestId("legacy-social-page-content"),
    ).not.toBeInTheDocument();
  });

  it("prepends a newly posted item into the feed instantly", () => {
    render(<DiscoverPage />);
    const post = { id: "post_1", content: "hello world" };
    act(() => {
      mocks.composerOnPosted?.(post);
    });
    expect(mocks.prependSpy).toHaveBeenCalledTimes(1);
    expect(mocks.prependSpy).toHaveBeenCalledWith(post);
  });

  it("shows a slim sign-in CTA instead of the composer when signed out", async () => {
    mocks.authState.isSignedIn = false;
    render(<DiscoverPage />);
    // The public page renders once the server check confirms the
    // signed-out verdict (walk2 D5c) — same page as before, reached
    // through the verification.
    const cta = await screen.findByRole("link", { name: /sign in/i });
    expect(cta).toHaveAttribute("href", "/sign-in?redirect_url=/discover");
    expect(screen.queryByTestId("composer")).not.toBeInTheDocument();
    // The feed itself stays visible to signed-out visitors.
    expect(screen.getByTestId("feed")).toBeInTheDocument();
  });

  it("walk2 D5c: client signed-out + server session valid renders the signed-in view", async () => {
    mocks.authState.isSignedIn = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ signedIn: true, userId: "user_123" }), {
          status: 200,
        }),
      ),
    );
    render(<DiscoverPage />);
    // Larry's defect: the client hook said signed out while his
    // server session was valid, and the public page stuck. The
    // signed-in experience must win once the server answers.
    expect(await screen.findByTestId("composer")).toBeInTheDocument();
    // The signed-out CTA copy is gone (the app shell's own sidebar
    // also carries a sign-in link, so assert on the CTA text, not
    // on links in general).
    expect(
      screen.queryByText(/Sign in to share your own posts/i),
    ).not.toBeInTheDocument();
  });

  it("offers a retry after the auth load timeout", () => {
    mocks.authState.isLoaded = false;
    vi.useFakeTimers();
    render(<DiscoverPage />);
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(
      screen.getByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
  });
});
