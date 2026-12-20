import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import { VoicePreferencesCard } from "./VoicePreferencesCard";
import { ThemeProvider } from "@/context/ThemeContext";

// The card's SettingsPrimitives bind to the applied theme (useTheme),
// like every production render under the app root — wrap accordingly.
function renderCard() {
  return render(
    <ThemeProvider>
      <VoicePreferencesCard />
    </ThemeProvider>,
  );
}

// Regression tests for the Settings → Voice card being a façade: its
// state used to live in a bare useState inside the settings page, so
// every toggle died on unmount and the Studio session never saw it.
// The card now writes the real preference keys VoiceSessionContext
// reads (litt:voice:autoSendEnabled / litt:voice:ttsEnabled, "1"/"0").

function toggleFor(title: string): HTMLElement {
  const label = screen.getByText(title).closest("label");
  if (!label) throw new Error(`No settings row found for "${title}"`);
  return within(label as HTMLElement).getByRole("switch");
}

describe("VoicePreferencesCard — persistence wiring", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("renders only controls backed by a real preference (no dead controls)", () => {
    renderCard();
    expect(screen.getByText("Auto-send")).toBeInTheDocument();
    expect(screen.getByText("Spoken replies")).toBeInTheDocument();
    // Removed — no consumer exists anywhere for these:
    expect(screen.queryByText("Barge-in")).not.toBeInTheDocument();
    expect(screen.queryByText(/Silence timeout/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Playback speed/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Spoken response length/i)).not.toBeInTheDocument();
  });

  it("auto-send starts on by default (nothing stored) and writes the real key on toggle", () => {
    renderCard();
    const toggle = toggleFor("Auto-send");
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(window.localStorage.getItem("litt:voice:autoSendEnabled")).toBe("0");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("litt:voice:autoSendEnabled")).toBe("1");
  });

  it("remount reads back the persisted auto-send value", () => {
    const first = renderCard();
    fireEvent.click(toggleFor("Auto-send"));
    expect(window.localStorage.getItem("litt:voice:autoSendEnabled")).toBe("0");
    first.unmount();

    renderCard();
    expect(toggleFor("Auto-send")).toHaveAttribute("aria-checked", "false");
  });

  it("honours an explicit off previously written by the Studio session", () => {
    // A stored "0" is an explicit user choice — it beats the new default-on.
    window.localStorage.setItem("litt:voice:autoSendEnabled", "0");
    renderCard();
    expect(toggleFor("Auto-send")).toHaveAttribute("aria-checked", "false");
  });

  it("honours a value previously written by the Studio session", () => {
    // The composer popover writes the same key via VoiceSessionContext.
    window.localStorage.setItem("litt:voice:autoSendEnabled", "1");
    renderCard();
    expect(toggleFor("Auto-send")).toHaveAttribute("aria-checked", "true");
  });

  it("is the one place voice selection lives — six named presets with Andrew selected by default", () => {
    renderCard();
    const options = screen.getAllByTestId("voice-preset-option");
    expect(options.map((o) => o.getAttribute("data-preset"))).toEqual([
      "aria", "sonia", "natasha", "andrew", "christopher", "ryan",
    ]);
    expect(screen.getByRole("button", { name: /Andrew/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Andrew/ })).toHaveTextContent("Selected");
  });

  it("Andrew remains selected across remounts/reloads (and after choosing another voice)", () => {
    const first = renderCard();
    expect(screen.getByRole("button", { name: /Andrew/ })).toHaveAttribute("aria-pressed", "true");
    first.unmount();

    // Simulated reload with the default storage: Andrew is still selected.
    const second = renderCard();
    expect(screen.getByRole("button", { name: /Andrew/ })).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("litt:voice:preset")).toBeNull();

    // An explicit Natasha pick persists; a later reload reads it back.
    fireEvent.click(screen.getByRole("button", { name: /Natasha/ }));
    expect(window.localStorage.getItem("litt:voice:preset")).toBe("natasha");
    second.unmount();
    renderCard();
    expect(screen.getByRole("button", { name: /Natasha/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("tapping a preset selects it and clears any stale raw browser voice pick", () => {
    window.localStorage.setItem("litt:voice:voiceName", "Google UK English Male");
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: /Christopher/ }));
    expect(screen.getByRole("button", { name: /Christopher/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Andrew/ })).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem("litt:voice:preset")).toBe("christopher");
    expect(window.localStorage.getItem("litt:voice:gender")).toBe("man");
    expect(window.localStorage.getItem("litt:voice:voiceName")).toBeNull();
  });

  it("spoken replies defaults off, persists on, and reads back on remount", () => {
    // Walk2 D4 (2026-12-19): Larry's walk verdict — typed turns stay
    // silent unless he explicitly opts in — superseded the Dec 13
    // default-on. Unset now reads OFF; a stored choice is honored.
    const first = renderCard();
    const toggle = toggleFor("Spoken replies");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("litt:voice:ttsEnabled")).toBe("1");
    first.unmount();

    renderCard();
    expect(toggleFor("Spoken replies")).toHaveAttribute("aria-checked", "true");
  });
});

