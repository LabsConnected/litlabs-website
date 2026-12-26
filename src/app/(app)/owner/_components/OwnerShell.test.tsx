import "@testing-library/jest-dom";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("next/navigation", () => ({ usePathname: () => "/owner" }));

import { OwnerShell } from "./OwnerShell";

describe("OwnerShell", () => {
  it("renders every nav item including unbuilt sections", () => {
    render(<OwnerShell><div>content</div></OwnerShell>);
    expect(screen.getByText("Overview")).toBeInTheDocument();
    expect(screen.getByText("Files & Documents")).toBeInTheDocument();
    expect(screen.getByText("Security & Backups")).toBeInTheDocument();
  });

  it("toggles the mobile nav panel", () => {
    render(<OwnerShell><div>content</div></OwnerShell>);
    const toggle = screen.getByTestId("owner-mobile-nav-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });
});
