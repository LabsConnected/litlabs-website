import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

// Mock the voice session context before importing the composer.
const startVoice = vi.fn();
const stopVoice = vi.fn();
const interrupt = vi.fn();
const toggleMute = vi.fn();
const speakText = vi.fn();
const clearVoiceSelection = vi.fn();
const speakVoicePreset = vi.fn().mockResolvedValue(undefined);
const stopEdgeVoice = vi.fn();
const voiceMock = {
  state: "idle",
  ttsEnabled: false,
  autoSendEnabled: true,
  errorMessage: null as string | null,
  transcriptCallback: null as ((text: string) => void) | null,
};

vi.mock("@/app/(app)/studio/context/VoiceSessionContext", () => ({
  useVoiceSession: () => ({
    voiceState: voiceMock.state,
    voiceOutputState: "idle",
    isMuted: false,
    startVoice,
    stopVoice,
    interrupt,
    toggleMute,
    setOnTurn: vi.fn(),
    speakText,
    stopSpeaking: vi.fn(),
    ttsEnabled: voiceMock.ttsEnabled,
    toggleTts: vi.fn(),
    autoSendEnabled: voiceMock.autoSendEnabled,
    toggleAutoSend: vi.fn(),
    cancelRecording: vi.fn(),
    micLevel: 0,
    transcript: "",
    recordingSeconds: 0,
    errorMessage: voiceMock.errorMessage,
    setOnTranscriptComplete: (cb: ((text: string) => void) | null) => { voiceMock.transcriptCallback = cb; },
    clearVoiceSelection,
  }),
  VoiceSessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/context/ThemeContext", () => ({
  useTheme: () => ({
    theme: "dark",
    resolvedColors: { accentColor: "#a8ff2f", textColor: "#fff", textMuted: "#888" },
    layoutStyle: "compact",
  }),
}));

vi.mock("@/features/voice/store/useVoiceStore", () => ({
  useVoiceStore: () => ({ setActiveAgent: vi.fn() }),
}));

vi.mock("@/features/voice/lib/edge-voice-client", () => ({
  speakVoicePreset: (...args: unknown[]) => speakVoicePreset(...args),
  stopEdgeVoice: () => stopEdgeVoice(),
}));

import CommandComposer, { sendErrorMessage } from "./CommandComposer";

describe("CommandComposer — Phase 1.1 functional tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceMock.state = "idle";
    voiceMock.errorMessage = null;
    voiceMock.ttsEnabled = false;
    voiceMock.autoSendEnabled = true;
    voiceMock.transcriptCallback = null;
  });

  it("submit calls the real send controller exactly once", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "Response from LiTT" });
    render(
      <CommandComposer
        value="Hello LiTT"
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("Hello LiTT", undefined);
  });

  it("shows the model chip on desktop (non-compact) and phone (compact) alike (walk fix, 2026-12-18)", () => {
    const onOpenSelector = vi.fn();
    const desktop = render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        modelLabel="LiTT Auto"
        onOpenSelector={onOpenSelector}
      />,
    );
    const chip = screen.getByTestId("composer-model-chip");
    expect(chip).toHaveTextContent("LiTT Auto");
    fireEvent.click(chip);
    expect(onOpenSelector).toHaveBeenCalledTimes(1);
    desktop.unmount();

    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        compact
        modelLabel="LiTT Auto"
        onOpenSelector={onOpenSelector}
      />,
    );
    expect(screen.getByTestId("composer-model-chip")).toHaveTextContent("LiTT Auto");
  });

  it("busy state exposes cancellation instead of submitting again", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "response" });
    const onCancel = vi.fn();
    render(
      <CommandComposer
        value="Hello"
        onChange={vi.fn()}
        onSend={onSend}
        onCancel={onCancel}
        busy={true}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel response/i }));
    await new Promise((r) => setTimeout(r, 50));
    expect(onSend).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("tags the send-button Stop as composer_stop (voice round 3)", async () => {
    const onCancel = vi.fn();
    render(
      <CommandComposer
        value="Hello"
        onChange={vi.fn()}
        onSend={vi.fn()}
        onCancel={onCancel}
        busy={true}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /cancel response/i }));
    await new Promise((r) => setTimeout(r, 50));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith("composer_stop");
  });

  it("tags the status-header Stop as status_header_stop (voice round 3)", async () => {
    const onCancel = vi.fn();
    render(
      <CommandComposer
        value="Hello"
        onChange={vi.fn()}
        onSend={vi.fn()}
        onCancel={onCancel}
        busy={true}
      />,
    );
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "thinking");
    fireEvent.click(screen.getByRole("button", { name: /stop response/i }));
    await new Promise((r) => setTimeout(r, 50));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith("status_header_stop");
  });

  it("clears text after successful submission", async () => {
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "response" });
    render(
      <CommandComposer
        value="Test message"
        onChange={onChange}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // onChange("") should have been called to clear the input
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("does not submit when input is empty and no attachments", async () => {
    const onSend = vi.fn();
    render(
      <CommandComposer
        value="   "
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    await new Promise((r) => setTimeout(r, 50));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("rejected send restores text", async () => {
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue({ accepted: false });
    render(
      <CommandComposer
        value="My message"
        onChange={onChange}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // Text should be restored after rejection
    expect(onChange).toHaveBeenCalledWith("My message");
  });

  it("does not restore a detached request into a different project's draft", async () => {
    let finish!: (result: { accepted: boolean; persisted: boolean; detached: boolean }) => void;
    const onChange = vi.fn();
    const onSend = vi.fn(() => new Promise<{ accepted: boolean; persisted: boolean; detached: boolean }>((resolve) => { finish = resolve; }));
    const view = (value: string) => <CommandComposer value={value} onChange={onChange} onSend={onSend} busy={false} />;
    const { rerender } = render(view("Project A draft"));
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    rerender(view("Project B draft"));
    await act(async () => finish({ accepted: false, persisted: false, detached: true }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalledWith("Project A draft");
    expect(screen.getByRole("textbox")).toHaveValue("Project B draft");
  });

  // 2026-12-03 Studio reliability audit: a rejected send previously
  // restored the text with zero indication of why — "nothing happened"
  // from the user's point of view. These confirm the reason is now shown.
  it.each([
    ["auth", /sign in again/i],
    ["loading", /starting up/i],
    ["provider", /provider couldn't complete/i],
    ["network", /network issue/i],
    ["validation", /couldn't be processed/i],
    ["conflict", /changed elsewhere/i],
  ] as const)("shows an actionable message for errorKind=%s", async (errorKind, expectedText) => {
    const onSend = vi.fn().mockResolvedValue({ accepted: false, persisted: false, errorKind });
    render(
      <CommandComposer value="My message" onChange={vi.fn()} onSend={onSend} busy={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(screen.getByTestId("composer-send-error")).toBeInTheDocument());
    expect(screen.getByTestId("composer-send-error")).toHaveTextContent(expectedText);
  });

  it("does not show an error for a user-initiated cancellation", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: false, persisted: false, errorKind: "cancelled" });
    render(
      <CommandComposer value="My message" onChange={vi.fn()} onSend={onSend} busy={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(screen.queryByTestId("composer-send-error")).not.toBeInTheDocument();
  });

  it("clears a shown error as soon as the user edits the restored text", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: false, persisted: false, errorKind: "network" });
    const onChange = vi.fn();
    render(
      <CommandComposer value="My message" onChange={onChange} onSend={onSend} busy={false} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /send message/i }));
    await waitFor(() => expect(screen.getByTestId("composer-send-error")).toBeInTheDocument());

    // Fires the real onChange handler (which clears sendError) — onChange
    // itself is mocked, so the controlled `value` prop doesn't actually
    // change; only the handler's side effect matters for this test.
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "My message edited" } });
    expect(screen.queryByTestId("composer-send-error")).not.toBeInTheDocument();
  });

  describe("sendErrorMessage — pure mapping", () => {
    it("returns null for a user-initiated cancellation (not a failure)", () => {
      expect(sendErrorMessage("cancelled")).toBeNull();
    });

    it("returns a truthful generic message for an unrecognized or missing errorKind, never silence", () => {
      expect(sendErrorMessage(undefined)).toBeTruthy();
      expect(sendErrorMessage("some-future-kind")).toBeTruthy();
    });

    it("walk2 D5a: only a true conflict gets the changed-elsewhere line", () => {
      expect(sendErrorMessage("conflict")).toBe(
        "This conversation changed elsewhere — refresh and try again.",
      );
      // A project stop-and-ask decision surfaces through its own
      // prompt, and a coded refusal through the Studio banner —
      // neither may borrow the changed-elsewhere copy.
      expect(sendErrorMessage("project_decision")).toBeNull();
      expect(sendErrorMessage("refusal")).toBeNull();
    });
  });

  it("accepted local command clears text without restoring", async () => {
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue({ accepted: true });
    render(
      <CommandComposer
        value="/clear"
        onChange={onChange}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // onChange("") to clear, but NOT restored with "/clear"
    expect(onChange).toHaveBeenCalledWith("");
    expect(onChange).not.toHaveBeenCalledWith("/clear");
  });

  it("two rapid clicks invoke controller once", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "response" });
    render(
      <CommandComposer
        value="Hello"
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
      />,
    );
    const sendBtn = screen.getByRole("button", { name: /send message/i });
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn); // rapid double-click
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("renders exactly one composer (no duplicate)", () => {
    const onSend = vi.fn();
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
      />,
    );
    // There should be exactly one textarea (the composer input)
    const textareas = screen.getAllByRole("textbox", { name: /message input/i });
    expect(textareas).toHaveLength(1);
  });

  it("keeps the message input on a full-width row", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
      />,
    );

    const input = screen.getByRole("textbox", { name: /message input/i });
    expect(input.className).toContain("w-full");
    expect(input.className).toContain("flex-none");
    expect(input.parentElement?.className).toContain("flex-wrap");
  });

  it("renders the active workspace context above the composer", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        contextLine={{ workspace: "Michigan Music Venue" }}
        busy={false}
      />,
    );

    expect(screen.getByTestId("studio-workspace-context").textContent).toContain(
      "Michigan Music Venue",
    );
  });

  it("keeps workspace context, input, and send control reachable on narrow sheets", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        contextLine={{ workspace: "Private LiTT workspace — created when you send", repo: "owner/a-very-long-project-name", branch: "main" }}
        busy={false}
      />,
    );

    const context = screen.getByTestId("studio-workspace-context");
    const input = screen.getByRole("textbox", { name: /message input/i });
    input.focus();

    expect(context.textContent).toContain("Private LiTT workspace");
    expect(context.className).toContain("flex-wrap");
    expect(context.className).toContain("max-w-full");
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole("button", { name: /send message/i })).toBeVisible();
  });

  it("hides the workspace context line when hideContextLine is set (mobile)", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        contextLine={{ workspace: "Michigan Music Venue" }}
        hideContextLine
        busy={false}
      />,
    );

    expect(screen.queryByTestId("studio-workspace-context")).toBeNull();
    // Input and send control stay reachable.
    expect(screen.getByRole("textbox", { name: /message input/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send message/i })).toBeVisible();
  });

  it("compact mode shrinks composer chrome while keeping 44px action targets", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        contextLine={{ workspace: "Michigan Music Venue" }}
        compact
        busy={false}
      />,
    );

    const input = screen.getByRole("textbox", { name: /message input/i });
    expect(input.style.minHeight).toBe("40px");
    // 44px action buttons are untouched in compact mode; the send
    // control is the Floating Glass A lime circle — 48px on every
    // tier since the layout finish (2026-12-19).
    expect(screen.getByRole("button", { name: /send message/i }).className).toContain("h-12");
  });

  it("shows no model picker and no execution-mode dropdown in the composer row (chat-bar cleanup, 2026-11-20)", () => {
    const onSend = vi.fn();
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={onSend}
        busy={false}
      />,
    );
    expect(screen.queryByRole("button", { name: /execution mode/i })).toBeNull();
    // Larry's clean bar: the round assistant/model selector button left
    // the composer row — the selector opens from the chat header menu
    // and the mobile Tools sheet instead (see UnifiedSelector.test.tsx).
    expect(screen.queryByRole("button", { name: /select assistant and model/i })).toBeNull();
    expect(screen.queryByTestId("unified-selector-trigger")).toBeNull();
  });

  it("renders the clean composer row: text box, attach, mic, send", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
      />,
    );

    expect(screen.getByRole("textbox", { name: /message input/i })).toBeTruthy();
    expect(screen.getByLabelText("Attach files, media, or links")).toBeTruthy();
    expect(screen.getByTestId("studio-send-button")).toBeTruthy();
    // No selector dialog can open from the composer anymore.
    expect(screen.queryByRole("dialog", { name: /select assistant and model/i })).toBeNull();
  });

  it("camera button opens camera preview popover", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
      />,
    );
    const camBtn = screen.getByRole("button", { name: /open camera preview/i });
    fireEvent.click(camBtn);
    // Camera preview popover should appear
    expect(screen.getByTestId("camera-preview")).toBeTruthy();
  });
});

describe("CommandComposer — mobile input sizing (Phase 1 #8)", () => {
  it("uses the studio-command-input class instead of an inline 14px font size", () => {
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
      />,
    );
    const input = screen.getByTestId("studio-command-input") as HTMLTextAreaElement;
    // The class carries 14px desktop / 16px mobile via CSS; an inline
    // fontSize would beat the global mobile 16px rule and trigger iOS zoom.
    expect(input.className).toContain("studio-command-input");
    expect(input.style.fontSize).toBe("");
  });
});

describe("CommandComposer — mode pills removed (auto is permanent)", () => {
  const renderComposer = () =>
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
      />,
    );

  it.each(["Auto", "Image", "Music", "Video", "Code", "Website"])(
    "does not render a %s mode pill",
    (label) => {
      renderComposer();
      expect(
        screen.queryByRole("button", { name: `LiTT ${label} mode` }),
      ).toBeNull();
    },
  );

  it("placeholder is the default agent placeholder — never mode-specific", () => {
    renderComposer();
    const input = screen.getByTestId("studio-command-input") as HTMLTextAreaElement;
    expect(input.placeholder.length).toBeGreaterThan(0);
    expect(input.placeholder).not.toMatch(
      /video tool|music tool|image you want LiTT to create|what website or app to build|what code to write/i,
    );
  });
});

describe("CommandComposer — F1 selection context chips (slice B)", () => {
  const makeSelection = (
    over: Partial<import("./studioSelectionPayload").StudioSelectionPayload> = {},
  ): import("./studioSelectionPayload").StudioSelectionPayload => ({
    kind: "preview-element",
    label: "Hero heading",
    sourceFile: "components/Hero.tsx",
    projectId: "proj-1",
    timestamp: 1727280000000,
    ...over,
  });

  const renderComposer = (props: Partial<Parameters<typeof CommandComposer>[0]> = {}) =>
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        {...props}
      />,
    );

  it("renders one chip per selection with label + source file", () => {
    renderComposer({
      selection: [
        makeSelection({ label: "Hero heading", sourceFile: "components/Hero.tsx" }),
        makeSelection({ label: "CTA button", sourceFile: "components/CTA.tsx", kind: "canvas-node" }),
      ],
    });
    const chips = screen.getAllByTestId("selection-context-chip");
    expect(chips).toHaveLength(2);
    expect(screen.getByTestId("selection-context-chips")).toBeInTheDocument();
    const labels = screen.getAllByTestId("selection-chip-label").map((el) => el.textContent);
    expect(labels).toEqual(["Hero heading", "CTA button"]);
    const sources = screen.getAllByTestId("selection-chip-source").map((el) => el.textContent);
    expect(sources).toEqual(["components/Hero.tsx", "components/CTA.tsx"]);
  });

  it("accepts a single (non-array) selection object", () => {
    renderComposer({ selection: makeSelection({ label: "Logo" }) });
    expect(screen.getAllByTestId("selection-context-chip")).toHaveLength(1);
    expect(screen.getByTestId("selection-chip-label").textContent).toBe("Logo");
  });

  it("renders route as the source when no sourceFile is present", () => {
    const sel = makeSelection({ label: "Pricing page" });
    delete (sel as Partial<typeof sel>).sourceFile;
    sel.route = "/pricing";
    renderComposer({ selection: sel });
    expect(screen.getByTestId("selection-chip-source").textContent).toBe("/pricing");
  });

  it("renders no source element when neither sourceFile nor route is present", () => {
    const sel = makeSelection({ label: "Logo" });
    delete (sel as Partial<typeof sel>).sourceFile;
    renderComposer({ selection: sel });
    expect(screen.queryByTestId("selection-chip-source")).toBeNull();
    expect(screen.getByTestId("selection-chip-label").textContent).toBe("Logo");
  });

  it("chip clear calls onClearSelectionItem with (index, item)", () => {
    const onClearSelectionItem = vi.fn();
    const items = [
      makeSelection({ label: "Hero heading" }),
      makeSelection({ label: "CTA button" }),
    ];
    renderComposer({ selection: items, onClearSelectionItem });
    const clearButtons = screen.getAllByTestId("selection-chip-clear");
    fireEvent.click(clearButtons[1]);
    expect(onClearSelectionItem).toHaveBeenCalledTimes(1);
    expect(onClearSelectionItem).toHaveBeenCalledWith(1, items[1]);
  });

  it("chip clear falls back to onClearSelectedElement when onClearSelectionItem is absent", () => {
    const onClearSelectedElement = vi.fn();
    renderComposer({ selection: makeSelection(), onClearSelectedElement });
    fireEvent.click(screen.getByTestId("selection-chip-clear"));
    expect(onClearSelectedElement).toHaveBeenCalledTimes(1);
  });

  it("structured selection takes precedence over the legacy selectedElement strip", () => {
    renderComposer({
      selection: makeSelection({ label: "Hero heading" }),
      contextLine: { selectedElement: "legacy label" },
    });
    expect(screen.getByTestId("selection-context-chips")).toBeInTheDocument();
    expect(screen.queryByTestId("selected-preview-context")).toBeNull();
  });

  it("legacy selectedElement strip still renders when no structured selection is given", () => {
    const onClearSelectedElement = vi.fn();
    renderComposer({
      contextLine: { selectedElement: "Hero heading" },
      onClearSelectedElement,
    });
    expect(screen.queryByTestId("selection-context-chips")).toBeNull();
    const strip = screen.getByTestId("selected-preview-context");
    expect(strip.textContent).toContain("Hero heading");
    fireEvent.click(screen.getByRole("button", { name: /clear selected preview element/i }));
    expect(onClearSelectedElement).toHaveBeenCalledTimes(1);
  });

  it("renders neither chips nor legacy strip when selection is null", () => {
    renderComposer({ selection: null });
    expect(screen.queryByTestId("selection-context-chips")).toBeNull();
    expect(screen.queryByTestId("selected-preview-context")).toBeNull();
  });

  it("chips row is viewport-safe (wraps, never forces page overflow)", () => {
    renderComposer({ selection: [makeSelection(), makeSelection({ label: "B" })] });
    const row = screen.getByTestId("selection-context-chips");
    expect(row.className).toContain("flex-wrap");
    expect(row.className).toContain("max-w-full");
    expect(row.className).toContain("overflow-x-auto");
  });
});

describe("CommandComposer — composer row cleanup (spec §2c)", () => {
  it("the glowing presence circle between mic and send is gone; mic and send stay", () => {
    render(
      <CommandComposer value="Hello" onChange={vi.fn()} onSend={vi.fn()} busy={false} />,
    );
    // The removed element was the LiTT presence indicator: a glowing
    // ring/dot labelled "LiTT is idle" / "LiTT is working".
    expect(screen.queryByLabelText(/LiTT is (idle|working)/)).toBeNull();
    expect(screen.queryByTitle(/LiTT is (idle|working)/)).toBeNull();
    // Mic and send controls are intact.
    expect(screen.getByRole("button", { name: /start voice/i })).toBeInTheDocument();
    expect(screen.getByTestId("studio-send-button")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send message/i })).toBeInTheDocument();
  });

  it("busy state still offers cancel on the send button (no presence ring needed)", () => {
    render(
      <CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} onCancel={vi.fn()} busy />,
    );
    expect(screen.queryByLabelText(/LiTT is working/)).toBeNull();
    expect(screen.getByRole("button", { name: /cancel response/i })).toBeInTheDocument();
  });
});


describe("CommandComposer — Larry phone voice correction (2026-12-11)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceMock.state = "idle";
    voiceMock.errorMessage = null;
    voiceMock.ttsEnabled = false;
    voiceMock.autoSendEnabled = true;
    voiceMock.transcriptCallback = null;
  });

  it("voice replies live on the bottom icon, no pill", () => {
    voiceMock.ttsEnabled = true;
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    expect(screen.queryByTestId("composer-tts-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: "Voice reply settings" })).toBeInTheDocument();
  });

  it("auto-send sends finalized dictation and speaks the reply as a voice turn", async () => {
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "I hear you, Larry." });
    render(<CommandComposer value="" onChange={vi.fn()} onSend={onSend} busy={false} />);
    await act(async () => {
      voiceMock.transcriptCallback?.("Eric can you hear me finally");
    });
    expect(onSend).toHaveBeenCalledWith("Eric can you hear me finally");
    expect(speakText).toHaveBeenCalledWith("I hear you, Larry.", { voiceTurn: true });
  });

  it("typing over a dictated draft cancels the voice reply — the typed send is NOT spoken as a voice turn (2026-12-19)", async () => {
    // Live defect: a typed answer was read aloud. The dictation flag
    // survived manual edits because the textarea only cleared it in
    // conversation mode / while speaking.
    voiceMock.autoSendEnabled = false;
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "Typed answer." });
    const { rerender } = render(
      <CommandComposer value="" onChange={onChange} onSend={onSend} busy={false} />,
    );
    act(() => {
      voiceMock.transcriptCallback?.("what can you do");
    });
    rerender(
      <CommandComposer value="what can you do" onChange={onChange} onSend={onSend} busy={false} />,
    );
    // The user edits the dictated text by hand — a typed turn now.
    fireEvent.change(screen.getByTestId("studio-command-input"), {
      target: { value: "what can you do exactly" },
    });
    rerender(
      <CommandComposer value="what can you do exactly" onChange={onChange} onSend={onSend} busy={false} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("studio-send-button"));
    });
    expect(onSend).toHaveBeenCalledWith("what can you do exactly", undefined);
    expect(speakText).toHaveBeenCalledWith("Typed answer.", { voiceTurn: false });
  });

  it("a detached send consumes the voice flag — the next typed send is not spoken as a voice turn (2026-12-19)", async () => {
    voiceMock.autoSendEnabled = false;
    const onChange = vi.fn();
    const onSend = vi
      .fn()
      .mockResolvedValueOnce({ detached: true })
      .mockResolvedValue({ accepted: true, reply: "Second answer." });
    const { rerender } = render(
      <CommandComposer value="" onChange={onChange} onSend={onSend} busy={false} />,
    );
    act(() => {
      voiceMock.transcriptCallback?.("build it");
    });
    rerender(
      <CommandComposer value="build it" onChange={onChange} onSend={onSend} busy={false} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("studio-send-button"));
    });
    // Detached: no reply spoken at all, and the flag is gone.
    expect(speakText).not.toHaveBeenCalled();
    rerender(
      <CommandComposer value="now a typed question" onChange={onChange} onSend={onSend} busy={false} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("studio-send-button"));
    });
    expect(speakText).toHaveBeenCalledWith("Second answer.", { voiceTurn: false });
  });

  it("review mode lands dictation in the composer with a labeled Send button", () => {
    voiceMock.autoSendEnabled = false;
    const onChange = vi.fn();
    const onSend = vi.fn().mockResolvedValue({ accepted: true, reply: "Okay." });
    const { rerender } = render(
      <CommandComposer value="" onChange={onChange} onSend={onSend} busy={false} />,
    );
    act(() => {
      voiceMock.transcriptCallback?.("No name is Larry");
    });
    expect(onChange).toHaveBeenCalledWith("No name is Larry");
    expect(onSend).not.toHaveBeenCalled();
    rerender(
      <CommandComposer value="No name is Larry" onChange={onChange} onSend={onSend} busy={false} />,
    );
    // Floating Glass A (2026-12-19): the send control is the labeled
    // lime circle — its accessible name carries the action now.
    expect(screen.getByTestId("studio-send-button")).toHaveAttribute("aria-label", "Send message");
  });

  it("the C+ status header carries listening with its Stop when auto-send is on", () => {
    voiceMock.state = "listening";
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    // C+ (2026-12-19): the recording strip is deleted; the ONE
    // status lives in the header inside the composer, with the
    // settled Pro HD label and the same stop-and-send action.
    const header = screen.getByTestId("composer-status-header");
    expect(header).toHaveAttribute("data-state", "listening");
    expect(header).toHaveTextContent("Listening");
    expect(screen.getByRole("button", { name: /stop and send recording/i })).toHaveTextContent(
      "Stop",
    );
    expect(screen.queryByTestId("recording-indicator")).toBeNull();
  });

  it("every control sits in ONE nowrap controls row — the send arrow can never wrap to its own row (walk follow-up, Larry 2026-12-18)", () => {
    // Regression: once the model chip was ungated on desktop
    // (#1325), the composer's wrapping panel pushed the send
    // button past the 404px chat column and it dropped to a row of
    // its own at 1280px and 1440px. The controls now live in a
    // dedicated flex-nowrap row; the model chip is the only
    // shrinkable member, so the row fits by truncating the chip,
    // never by wrapping Send.
    render(
      <CommandComposer
        value="hello"
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        modelLabel="LiTT Auto"
        onOpenSelector={vi.fn()}
      />,
    );
    const row = screen.getByTestId("composer-controls-row");
    expect(row.className).toContain("flex-nowrap");
    // Attach, the model chip, and Send are all members of the row.
    expect(row.contains(screen.getByRole("button", { name: /attach files/i }))).toBe(true);
    expect(row.contains(screen.getByTestId("composer-model-chip"))).toBe(true);
    expect(row.contains(screen.getByTestId("studio-send-button"))).toBe(true);
    // The chip — not the send button — absorbs any squeeze.
    expect(screen.getByTestId("composer-model-chip").className).toContain("min-w-0");
    expect(screen.getByTestId("composer-model-chip").className).toContain("shrink");
    expect(screen.getByTestId("studio-send-button").className).toContain("shrink-0");
    // No control was removed to make the row fit: speaker, mic and
    // the voice-bar button all render inside the row too.
    expect(row.contains(screen.getByTestId("composer-tts-settings"))).toBe(true);
    expect(row.contains(screen.getByTestId("composer-voice-bar-button"))).toBe(true);
  });
});


describe("CommandComposer — one Reply Speech sheet (Larry 2026-12-16)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    voiceMock.state = "idle";
    voiceMock.errorMessage = null;
    voiceMock.ttsEnabled = true;
    voiceMock.autoSendEnabled = true;
    voiceMock.transcriptCallback = null;
    // These tests exercise the SUPPORTED sheet: jsdom ships no
    // speechSynthesis, so stub the browser speech voice in.
    vi.stubGlobal("speechSynthesis", {
      cancel: vi.fn(),
      speak: vi.fn(),
      getVoices: vi.fn(() => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("speaker opens the Reply Speech sheet, not the old clutter panel — and there is no settings gear", () => {
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    // Larry, 2026-12-18: the composer settings GEAR is removed; the
    // speaker is the only voice door in the composer.
    expect(screen.queryByTestId("composer-settings-button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    expect(screen.getByTestId("tts-popover")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-settings-sheet")).toBeNull();
    expect(screen.queryByTestId("voice-picker-list")).toBeNull();
    expect(screen.queryByText(/Google (US|UK) English/)).toBeNull();
    expect(screen.getByRole("switch", { name: /Read replies aloud/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("switch", { name: /Auto-send voice/ })).toHaveAttribute("aria-checked", "true");
  });

  it("shows exactly the six named presets with Andrew selected by default", () => {
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    const options = screen.getAllByTestId("voice-preset-option");
    // Two columns of three (Larry, 2026-12-18): women Aria, Sonia,
    // Natasha; men Andrew, Christopher, Ryan. Woman and Guy are gone.
    expect(options.map((o) => o.getAttribute("data-preset"))).toEqual([
      "aria", "sonia", "natasha", "andrew", "christopher", "ryan",
    ]);
    const dropdown = screen.getByTestId("voice-preset-dropdown");
    expect(dropdown).toHaveValue("andrew");
    for (const label of ["Aria", "Sonia", "Natasha", "Andrew", "Christopher", "Ryan"]) {
      expect(screen.getByRole("option", { name: new RegExp(label) })).toBeInTheDocument();
    }
    expect(screen.getByTestId("voice-preset-selected-label")).toHaveTextContent("Andrew");
    expect(screen.getByRole("option", { name: /Sonia/ })).toHaveTextContent("en-GB");
    expect(screen.getByRole("option", { name: /Natasha/ })).toHaveTextContent("en-AU");
  });

  it("tapping Christopher selects him, clears any raw voice pick, and previews by ear", () => {
    window.localStorage.setItem("litt:voice:voiceName", "Google UK English Male");
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    fireEvent.change(screen.getByTestId("voice-preset-dropdown"), { target: { value: "christopher" } });
    expect(screen.getByTestId("voice-preset-dropdown")).toHaveValue("christopher");
    expect(screen.getByTestId("voice-preset-selected-label")).toHaveTextContent("Christopher");
    expect(clearVoiceSelection).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("litt:voice:preset")).toBe("christopher");
    expect(window.localStorage.getItem("litt:voice:gender")).toBe("man");
    expect(window.localStorage.getItem("litt:voice:voiceName")).toBeNull();
    expect(stopEdgeVoice).toHaveBeenCalled();
    expect(speakVoicePreset).toHaveBeenCalledWith("Hi Larry, this is LiTT, Christopher voice.", "christopher");
  });

  it("keeps the compact status and Live Site switch in the same sheet", () => {
    const onOpenLiveSite = vi.fn();
    render(
      <CommandComposer
        value=""
        onChange={vi.fn()}
        onSend={vi.fn()}
        busy={false}
        liveSiteOn={false}
        onOpenLiveSite={onOpenLiveSite}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    expect(screen.getByTestId("settings-status-row")).toHaveTextContent("Live feed connected");
    fireEvent.click(screen.getByTestId("settings-live-site-toggle"));
    expect(onOpenLiveSite).toHaveBeenCalledTimes(1);
  });

  it("Hear replays the already-selected voice and clears a legacy raw pick", () => {
    window.localStorage.setItem("litt:voice:voiceName", "Google UK English Male");
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    // Andrew is already selected — a native select fires no change
    // for re-choosing him, so Hear is the tap-to-hear door.
    expect(screen.getByTestId("voice-preset-dropdown")).toHaveValue("andrew");
    fireEvent.click(screen.getByTestId("voice-preset-replay"));
    expect(clearVoiceSelection).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("litt:voice:preset")).toBe("andrew");
  });

  it("voice presets live in one dropdown, not a tile grid", () => {
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    expect(screen.getByTestId("voice-preset-dropdown")).toBeInTheDocument();
    expect(screen.queryByTestId("voice-preset-grid")).toBeNull();
    expect(screen.getAllByTestId("voice-preset-option")).toHaveLength(6);
    expect(screen.getByText("Live feed connected").className).not.toContain("truncate");
  });
});

describe("CommandComposer — browser without voice support (in-app WebView)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    voiceMock.state = "idle";
    voiceMock.errorMessage = null;
    voiceMock.ttsEnabled = true;
    voiceMock.autoSendEnabled = true;
    voiceMock.transcriptCallback = null;
    // No speechSynthesis stubs here: jsdom has none, which is exactly
    // the Facebook / Instagram WebView situation under test.
    expect("speechSynthesis" in window).toBe(false);
  });

  it("the Reply Speech sheet shows a plain note, not dead spoken-reply controls", () => {
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice reply settings" }));
    const note = screen.getByTestId("tts-unsupported-note");
    expect(note).toHaveTextContent("Spoken replies aren't available in this browser");
    expect(note).toHaveTextContent("try Chrome or the LiTT app");
    expect(screen.queryByRole("switch", { name: /Read replies aloud/ })).toBeNull();
    expect(screen.queryAllByTestId("voice-preset-option")).toHaveLength(0);
    // Input-side controls in the same sheet are unaffected.
    expect(screen.getByRole("switch", { name: /Auto-send voice/ })).toBeInTheDocument();
  });

  it("the unsupported mic state renders as a grey note, never the red error", () => {
    voiceMock.state = "unsupported";
    voiceMock.errorMessage =
      "Voice input isn't supported in this browser. Try Chrome or Edge, or type your message instead.";
    render(<CommandComposer value="" onChange={vi.fn()} onSend={vi.fn()} busy={false} />);
    const note = screen.getByTestId("mic-unsupported-note");
    expect(note).toHaveTextContent("Voice input isn't supported in this browser");
    expect(note.getAttribute("role")).toBe("status");
    expect(screen.queryByTestId("mic-error-status")).toBeNull();
  });
});

describe("CommandComposer — voice bar props contract", () => {
  it("passes only onClose to VoiceBar; presets live in settings", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/app/(app)/studio/components/CommandComposer.tsx"),
      "utf8",
    );
    const barJsx = source.match(/<VoiceBar[\s\S]*?\/>/)?.[0] ?? "";
    expect(barJsx).toContain("onClose=");
    // No orb panel, no hide-to-mini: the bar is the only surface.
    expect(source).not.toContain("<VoiceOrbPanel");
    expect(barJsx).not.toContain("onHide=");
    expect(barJsx).not.toContain("voicePreset=");
    expect(barJsx).not.toContain("onSelectVoicePreset=");
    // Preset switching itself is preserved through the settings path.
    expect(source).toContain("onSelectVoicePreset={chooseVoicePreset}");
  });
});
