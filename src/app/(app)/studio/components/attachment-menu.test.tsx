import "@testing-library/jest-dom";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import AttachmentMenu, { type AttachmentMenuProps } from "./AttachmentMenu";
import { classifyFile, validateFile } from "../lib/attachment-types";

/**
 * Combined AttachmentMenu suite for PR #1199.
 *
 * Two provenances, kept intact:
 *  - "AttachmentMenu" (below): the menu-behavior suite from the Devin lane
 *    (render, dismissal, action close semantics, link sub-view, limit).
 *  - "AttachmentMenu file-picker lifetime" + "attachment-types HEIC
 *    classification": the Android regression suite. Root cause of the
 *    defect: the pick handler clicked the hidden file input and then
 *    synchronously closed the menu, unmounting that input while Android's
 *    external file picker was still open. The picker's selection is
 *    delivered to the input's change event on return — with the input
 *    gone, no change ever fired: no attachment chip, no error, no upload.
 *    The fix keeps the inputs mounted for the composer's lifetime and
 *    closes the menu only from the input's own onChange.
 */

// Mock portal — AttachmentMenu renders inline (no portal), so no mock needed

describe("AttachmentMenu", () => {
  const defaultProps = {
    open: true,
    onClose: vi.fn(),
    onFiles: vi.fn(),
    onCamera: vi.fn(),
    onRecordVideo: vi.fn(),
    onRecordAudio: vi.fn(),
    onScreenCapture: vi.fn(),
    onLink: vi.fn(),
    onProjectFile: vi.fn(),
    attachmentCount: 0,
    anchorRect: {
      top: 600,
      bottom: 640,
      left: 100,
      right: 140,
      width: 40,
      height: 40,
      x: 100,
      y: 600,
      toJSON: () => "{}",
    } as DOMRect,
    triggerRef: { current: null },
  };

  it("renders menu items when open", () => {
    render(<AttachmentMenu {...defaultProps} />);
    expect(screen.getByTestId("attachment-menu")).toBeTruthy();
    expect(screen.getByText("Upload files")).toBeTruthy();
    expect(screen.getByText("Take photo")).toBeTruthy();
    expect(screen.getByText("Paste link")).toBeTruthy();
  });

  it("closes on Escape key", () => {
    const onClose = vi.fn();
    render(<AttachmentMenu {...defaultProps} onClose={onClose} />);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("does not close on non-Escape key", () => {
    const onClose = vi.fn();
    render(<AttachmentMenu {...defaultProps} onClose={onClose} />);

    fireEvent.keyDown(document, { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on outside click (not on trigger)", () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const triggerRef = { current: document.createElement("button") };
    render(<AttachmentMenu {...defaultProps} onClose={onClose} triggerRef={triggerRef} />);

    // Advance past the setTimeout(0) that delays listener registration
    act(() => {
      vi.advanceTimersByTime(1);
    });

    // Click on an element outside the menu and not the trigger
    const outside = document.createElement("div");
    document.body.appendChild(outside);

    act(() => {
      fireEvent.mouseDown(outside);
    });

    expect(onClose).toHaveBeenCalled();
    document.body.removeChild(outside);
    vi.useRealTimers();
  });

  it("does not close when clicking the trigger button (prevents race)", () => {
    const onClose = vi.fn();
    const triggerBtn = document.createElement("button");
    const triggerRef = { current: triggerBtn };
    render(<AttachmentMenu {...defaultProps} onClose={onClose} triggerRef={triggerRef} />);

    act(() => {
      fireEvent.mouseDown(triggerBtn);
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes after selecting an action (camera)", () => {
    const onClose = vi.fn();
    const onCamera = vi.fn();
    render(<AttachmentMenu {...defaultProps} onClose={onClose} onCamera={onCamera} />);

    fireEvent.click(screen.getByText("Take photo"));
    expect(onCamera).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("closes after selecting record video", () => {
    const onClose = vi.fn();
    const onRecordVideo = vi.fn();
    render(<AttachmentMenu {...defaultProps} onClose={onClose} onRecordVideo={onRecordVideo} />);

    fireEvent.click(screen.getByText("Record video"));
    expect(onRecordVideo).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("shows link input when 'Paste link' is clicked and does not close immediately", () => {
    const onClose = vi.fn();
    render(<AttachmentMenu {...defaultProps} onClose={onClose} />);

    fireEvent.click(screen.getByText("Paste link"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("https://youtube.com/watch?v=...")).toBeTruthy();
  });

  it("disables actions when attachment limit is reached", () => {
    render(<AttachmentMenu {...defaultProps} attachmentCount={10} />);
    expect(screen.getByText(/Attachment limit reached/)).toBeTruthy();
  });
});

function makeProps(overrides: Partial<AttachmentMenuProps> = {}): AttachmentMenuProps {
  return {
    open: true,
    onClose: vi.fn(),
    onFiles: vi.fn(),
    onCamera: vi.fn(),
    onRecordVideo: vi.fn(),
    onRecordAudio: vi.fn(),
    onScreenCapture: vi.fn(),
    onLink: vi.fn(),
    onProjectFile: vi.fn(),
    attachmentCount: 0,
    anchorRect: { top: 400, left: 8 } as DOMRect,
    ...overrides,
  };
}

function imagesInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(
    'input[type="file"][accept*="image/png"]',
  );
  if (!input) throw new Error("images file input not found");
  return input;
}

describe("AttachmentMenu file-picker lifetime", () => {
  it("does not close the menu when a picker action is chosen", () => {
    const props = makeProps();
    render(<AttachmentMenu {...props} />);

    const button = screen.getByText("Upload images").closest("button");
    if (!button) throw new Error("Upload images button not found");
    fireEvent.click(button);

    // The picker is now open on the device. Closing here is what used to
    // destroy the input before the selection could come back.
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("attachment-menu")).toBeInTheDocument();
  });

  it("keeps the file inputs mounted after the menu closes, so a late change still reaches onFiles", () => {
    const props = makeProps();
    const { container, rerender } = render(<AttachmentMenu {...props} />);

    const button = screen.getByText("Upload images").closest("button");
    if (!button) throw new Error("Upload images button not found");
    fireEvent.click(button);

    const input = imagesInput(container);
    expect(document.contains(input)).toBe(true);

    // The parent closes the menu (open=false) while the picker is up —
    // the panel goes away but the input must survive.
    rerender(<AttachmentMenu {...props} open={false} />);
    expect(screen.queryByTestId("attachment-menu")).not.toBeInTheDocument();
    expect(document.contains(input)).toBe(true);
    expect(imagesInput(container)).toBe(input);

    // The picker returns a selection: the change event fires on the
    // still-mounted input and the file reaches the composer.
    const file = new File(["fake-jpeg"], "photo.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });

    expect(props.onFiles).toHaveBeenCalledTimes(1);
    const delivered = (props.onFiles as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as FileList;
    expect(delivered.length).toBe(1);
    expect(delivered[0].name).toBe("photo.jpg");
    // …and only now — after the selection arrived — does the menu close.
    expect(props.onClose).toHaveBeenCalled();
  });

  it("offers HEIC photos in the images picker accept list", () => {
    const { container } = render(<AttachmentMenu {...makeProps()} />);
    const accept = imagesInput(container).getAttribute("accept") ?? "";
    expect(accept).toContain("image/heic");
    expect(accept).toContain("image/heif");
    expect(accept).toContain(".heic");
    expect(accept).toContain(".heif");
  });
});

describe("attachment-types HEIC classification", () => {
  it("classifies HEIC/HEIF files as images and validates them", () => {
    const heic = new File(["x"], "IMG_0001.HEIC", { type: "image/heic" });
    expect(classifyFile(heic)).toBe("image");
    expect(validateFile(heic).ok).toBe(true);

    // Android content providers often hand back an empty MIME type —
    // the extension alone must still classify the photo as an image.
    const noMime = new File(["x"], "IMG_0002.heic", { type: "" });
    expect(classifyFile(noMime)).toBe("image");
    expect(validateFile(noMime).ok).toBe(true);

    const heif = new File(["x"], "IMG_0003.heif", { type: "image/heif" });
    expect(classifyFile(heif)).toBe("image");
  });
});

describe("AttachmentMenu file inputs — Android WebView chooser (2026-12-05 live failure)", () => {
  // Live evidence (staging candidate 52f96fc0, Android in-app
  // browser): "Upload images" tapped twice opened NO file picker and
  // the menu just stayed open. The inputs were mounted (PR #1199) but
  // styled display:none (Tailwind `hidden`): a programmatic .click()
  // on a display:none file input opens the chooser in desktop Chrome
  // but is silently ignored by Android WebView. The inputs are now
  // `sr-only` — rendered (1px, clipped) but never display:none.
  it("renders every picker input without display:none so WebView can open the chooser", () => {
    const { container } = render(<AttachmentMenu {...makeProps()} />);
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="file"]');
    expect(inputs.length).toBe(4);
    for (const input of inputs) {
      expect(input.className).not.toContain("hidden");
      expect(input.className).toContain("sr-only");
    }
  });

  it("clicking 'Upload images' invokes the images input's click (the chooser trigger)", () => {
    const { container } = render(<AttachmentMenu {...makeProps()} />);
    const input = imagesInput(container);
    const clickSpy = vi.spyOn(input, "click");

    const button = screen.getByText("Upload images").closest("button");
    if (!button) throw new Error("Upload images button not found");
    fireEvent.click(button);

    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("clicking 'Upload files' invokes the files input's click", () => {
    const { container } = render(<AttachmentMenu {...makeProps()} />);
    const input = container.querySelector<HTMLInputElement>(
      'input[type="file"][accept*=".pdf"]',
    );
    if (!input) throw new Error("files file input not found");
    const clickSpy = vi.spyOn(input, "click");

    const button = screen.getByText("Upload files").closest("button");
    if (!button) throw new Error("Upload files button not found");
    fireEvent.click(button);

    expect(clickSpy).toHaveBeenCalledTimes(1);
  });
});
