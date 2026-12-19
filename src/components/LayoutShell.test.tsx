import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Walk2 D5c (2026-12-19) — LayoutShell hybrid chrome.
 *
 * On hybrid public paths (/discover, /marketplace, /hire,
 * /showcase) the shell chose marketing chrome from the client auth
 * hook alone; the client context can present a signed-out default
 * while a valid server session exists, so a signed-in user got the
 * signed-out frame (Larry's Discover walk). The shell now verifies
 * a client signed-out verdict against GET /api/user/session —
 * the same hook the pages use — before committing to chrome:
 * client-out + server-in renders the app shell; both out renders
 * today's marketing chrome; client-in is unchanged.
 */

const mocks = vi.hoisted(() => ({
  pathname: "/discover",
  authState: { isLoaded: true, isSignedIn: true },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}));

vi.mock("@/hooks/useClerkAuth", () => ({
  useClerkAuth: () => mocks.authState,
}));

vi.mock("@/components/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="app-shell">{children}</div>
  ),
}));
vi.mock("@/components/FooterWrapper", () => ({ default: () => null }));
vi.mock("@/components/CookieConsent", () => ({ default: () => null }));
vi.mock("@/components/UserSync", () => ({ default: () => null }));
vi.mock("@/components/AnimatedBackgroundWrapper", () => ({ default: () => null }));
vi.mock("@/components/ServiceWorkerRegistration", () => ({ default: () => null }));
vi.mock("@/components/youtube/YouTubePlayerShell", () => ({
  YouTubePlayerShell: () => null,
}));
vi.mock("@/components/marketing/MarketingHeader", () => ({
  default: () => <div data-testid="marketing-header" />,
}));
vi.mock("@/components/marketing/MarketingFooter", () => ({
  default: () => <div data-testid="marketing-footer" />,
}));

import LayoutShell from "./LayoutShell";
import { resetServerSessionProbeCache } from "@/hooks/useServerSessionCheck";

function stubSessionProbe(signedIn: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      signedIn
        ? new Response(JSON.stringify({ signedIn: true, userId: "user_123" }), { status: 200 })
        : new Response(JSON.stringify({ signedIn: false }), { status: 401 }),
    ),
  );
}

describe("LayoutShell — hybrid chrome (walk2 D5c)", () => {
  beforeEach(() => {
    mocks.pathname = "/discover";
    mocks.authState = { isLoaded: true, isSignedIn: true };
    resetServerSessionProbeCache();
    stubSessionProbe(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("client signed-in → app shell, no probe needed", () => {
    render(
      <LayoutShell>
        <p>page body</p>
      </LayoutShell>,
    );
    expect(screen.getByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("marketing-header")).not.toBeInTheDocument();
  });

  it("client signed-out + server signed-out → today's marketing chrome", async () => {
    mocks.authState = { isLoaded: true, isSignedIn: false };
    render(
      <LayoutShell>
        <p>page body</p>
      </LayoutShell>,
    );
    expect(await screen.findByTestId("marketing-header")).toBeInTheDocument();
    expect(screen.queryByTestId("app-shell")).not.toBeInTheDocument();
  });

  it("client signed-out + server session valid → app shell (Larry's defect)", async () => {
    mocks.authState = { isLoaded: true, isSignedIn: false };
    stubSessionProbe(true);
    render(
      <LayoutShell>
        <p>page body</p>
      </LayoutShell>,
    );
    expect(await screen.findByTestId("app-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("marketing-header")).not.toBeInTheDocument();
  });
});
