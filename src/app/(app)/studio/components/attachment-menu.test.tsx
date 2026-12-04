import "@testing-library/jest-dom";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import AttachmentMenu, { type AttachmentMenuProps } from "./AttachmentMenu";
import { classifyFile, validateFile } from "../lib/attachment-types";

/**
 * Regression tests for the Android media-upload defect (2026-12-04).
 *
 * Root cause: AttachmentMenu's pick handler clicked the hidden file
 * input and then synchronously closed the menu, unmounting that input
 * while Android's external file picker was still open. The picker's
 * selection is delivered to the input's change event on return — with
 * the input gone, no change ever fired: no attachment chip, no error,
 * no upload. These tests pin the two halves of the fix:
 *   1. Choosing a picker action does NOT close the menu.
 *   2. The file inputs stay mounted even after the menu panel closes,
 *      so a change event that arrives afterwards still reaches onFiles.
 */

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
