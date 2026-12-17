import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import RestoreContextLine from "./RestoreContextLine";

const restore = {
  projectId: "p1",
  projectName: "AAA Roofing",
  conversationId: "c1",
  workspaceTool: "code",
};

describe("RestoreContextLine remembered-project indicator", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ restore }),
      })),
    );
  });

  it("shows a small remembered indicator with resume + clean-start wording", async () => {
    render(<RestoreContextLine />);
    const line = await screen.findByTestId("restore-context-line");
    expect(line).toHaveTextContent(/Remembered:/);
    expect(line).toHaveTextContent(/nothing carries over/);
    expect(screen.getByRole("link", { name: "AAA Roofing" })).toHaveAttribute(
      "href",
      "/studio?project=p1&conversation=c1&tool=code",
    );
  });

  it("dismiss hides only the indicator for this session", async () => {
    render(<RestoreContextLine />);
    await screen.findByTestId("restore-context-line");
    fireEvent.click(screen.getByTestId("restore-context-dismiss"));
    expect(screen.queryByTestId("restore-context-line")).not.toBeInTheDocument();
    expect(
      window.sessionStorage.getItem("litt:restore-indicator-dismissed:p1"),
    ).toBe("1");
  });

  it("stays hidden when already dismissed this session", async () => {
    window.sessionStorage.setItem("litt:restore-indicator-dismissed:p1", "1");
    render(<RestoreContextLine />);
    // Give the fetch effect a tick; indicator must never appear.
    await Promise.resolve();
    expect(screen.queryByTestId("restore-context-line")).not.toBeInTheDocument();
  });

  it("renders nothing without a remembered project", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ restore: null }) })),
    );
    render(<RestoreContextLine />);
    await Promise.resolve();
    expect(screen.queryByTestId("restore-context-line")).not.toBeInTheDocument();
  });
});
