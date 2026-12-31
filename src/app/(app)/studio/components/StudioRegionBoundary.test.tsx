import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import StudioRegionBoundary from "./StudioRegionBoundary";

function Boom(): never {
  throw new Error("kaboom");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("StudioRegionBoundary", () => {
  it("renders children untouched when nothing crashes", () => {
    render(
      <StudioRegionBoundary label="Studio header">
        <div>header content</div>
      </StudioRegionBoundary>,
    );
    expect(screen.getByText("header content")).toBeTruthy();
    expect(screen.queryByTestId("studio-region-error")).toBeNull();
  });

  it("a crashing region fails alone: honest Retry state, siblings survive, no extra header element", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <div>
        <StudioRegionBoundary label="Studio header">
          <Boom />
        </StudioRegionBoundary>
        <div>chat still here</div>
      </div>,
    );
    const alert = screen.getByTestId("studio-region-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Studio header hit a snag");
    expect(screen.getByText("chat still here")).toBeTruthy();
    // The shell pins exactly one <header>; the fallback must not add one.
    expect(document.querySelectorAll("header")).toHaveLength(0);
  });

  it("Retry re-renders the region once it can render again", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldThrow = true;
    function Flaky() {
      if (shouldThrow) throw new Error("first render only");
      return <div>recovered</div>;
    }
    render(
      <StudioRegionBoundary label="Board">
        <Flaky />
      </StudioRegionBoundary>,
    );
    expect(screen.getByTestId("studio-region-error")).toBeTruthy();
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("recovered")).toBeTruthy();
    expect(screen.queryByTestId("studio-region-error")).toBeNull();
  });
});
