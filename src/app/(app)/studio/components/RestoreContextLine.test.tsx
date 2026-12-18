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

  it("shows the remembered chip only — the explainer line under it is gone", async () => {
    render(<RestoreContextLine />);
    const line = await screen.findByTestId("restore-context-line");
    expect(line).toHaveTextContent(/Remembered:/);
    // Larry, 2026-12-18 phone walk: the long "Resume it, or just
    // describe something new below…" line stacked under the chip is
    // removed — the entry card already says describing works, and
    // the line cost real card height. The chip itself stays.
    expect(line).not.toHaveTextContent(/Resume it/);
    expect(line).not.toHaveTextContent(/nothing carries over/);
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
