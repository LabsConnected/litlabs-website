import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

/**
 * No-wallpapers audit (approved-redesign piece 8, 2026-12-27): Studio
 * is a dense, interactive surface like the already-excluded
 * /admin/terminal — the global animated wallpaper must never render
 * behind it, at any nested /studio path.
 */
let mockPathname = "/studio";
vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

vi.mock("@/components/AnimatedBackground", () => ({
  default: () => <div data-testid="animated-background" />,
}));

import AnimatedBackgroundWrapper from "./AnimatedBackgroundWrapper";

describe("AnimatedBackgroundWrapper — no wallpapers in Studio", () => {
  it("renders nothing on /studio", () => {
    mockPathname = "/studio";
    const { queryByTestId } = render(<AnimatedBackgroundWrapper />);
    expect(queryByTestId("animated-background")).toBeNull();
  });

  it("renders nothing on nested /studio paths", () => {
    mockPathname = "/studio/some-project";
    const { queryByTestId } = render(<AnimatedBackgroundWrapper />);
    expect(queryByTestId("animated-background")).toBeNull();
  });

  it("still renders nothing on the already-excluded /admin/terminal (unchanged)", () => {
    mockPathname = "/admin/terminal";
    const { queryByTestId } = render(<AnimatedBackgroundWrapper />);
    expect(queryByTestId("animated-background")).toBeNull();
  });

  it("still shows the wallpaper everywhere else", () => {
    mockPathname = "/dashboard";
    const { queryByTestId } = render(<AnimatedBackgroundWrapper />);
    expect(queryByTestId("animated-background")).toBeTruthy();
  });
});
