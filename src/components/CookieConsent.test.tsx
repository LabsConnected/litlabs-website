import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

const pathname = vi.hoisted(() => ({ value: "/studio" }));

vi.mock("next/navigation", () => ({
  usePathname: () => pathname.value,
}));
vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    resolvedColors: {
      accentColor: "#a8ff2f",
      boxBg: "#111",
      textColor: "#fff",
      headerColor: "#fff",
      borderColor: "#333",
      bgColor: "#000",
      linkColor: "#a8ff2f",
    },
  }),
}));
vi.mock("@/lib/cookie-consent", () => ({
  getConsent: () => null,
  saveConsent: vi.fn(),
}));

import CookieConsent from "./CookieConsent";

describe("CookieConsent", () => {
  beforeEach(() => {
    pathname.value = "/studio";
  });

  it("never renders inside Studio, even with no consent record on a fresh origin", () => {
    render(<CookieConsent />);
    expect(screen.queryByText("Cookie preferences")).toBeNull();
  });

  it("still renders outside Studio when no consent record exists", async () => {
    pathname.value = "/";
    render(<CookieConsent />);
    expect(await screen.findByText("Cookie preferences")).toBeTruthy();
  });
});
