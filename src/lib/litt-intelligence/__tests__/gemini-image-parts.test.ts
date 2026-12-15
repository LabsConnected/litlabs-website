/**
 * Gemini image serialization — remote upload URLs must reach the model.
 *
 * Uploaded Studio attachments are remote https URLs (Supabase storage),
 * not data URLs. toGeminiContent used to run every image through
 * parseImageDataUrl, which returns null for non-data URLs, so remote
 * images were silently dropped and the model answered as if no photo
 * was sent (staging 2026-12-04 22:39 ET: the photo-only turn's reply
 * was a generic greeting). Remote URLs now serialize as Gemini
 * fileData parts; data URLs keep the inlineData path.
 */

import { describe, it, expect } from "vitest";
import { toGeminiContent } from "@/lib/litt-intelligence/llm-tool-calling";

const REMOTE_PNG =
  "https://projectref.supabase.co/storage/v1/object/public/media/123_photo.png";

describe("toGeminiContent image parts", () => {
  it("carries a remote https upload URL as a fileData part", () => {
    const out = toGeminiContent({ role: "user", content: "", images: [REMOTE_PNG] });
    expect(out.role).toBe("user");
    expect(out.parts).toContainEqual({
      fileData: { mimeType: "image/png", fileUri: REMOTE_PNG },
    });
    expect(out.parts.some((p) => p.inlineData)).toBe(false);
  });

  it("derives the fileData mimeType from the URL extension, ignoring the query string", () => {
    const jpg = toGeminiContent({
      role: "user",
      content: "look",
      images: ["https://example.com/a.jpg?token=xyz"],
    });
    expect(jpg.parts).toContainEqual({
      fileData: { mimeType: "image/jpeg", fileUri: "https://example.com/a.jpg?token=xyz" },
    });

    const webp = toGeminiContent({
      role: "user",
      content: "look",
      images: ["https://example.com/b.webp"],
    });
    expect(webp.parts).toContainEqual({
      fileData: { mimeType: "image/webp", fileUri: "https://example.com/b.webp" },
    });
  });

  it("falls back to image/jpeg for a remote URL with no recognizable extension", () => {
    const out = toGeminiContent({
      role: "user",
      content: "",
      images: ["https://example.com/media/abc123"],
    });
    expect(out.parts).toContainEqual({
      fileData: { mimeType: "image/jpeg", fileUri: "https://example.com/media/abc123" },
    });
  });

  it("still inlines data URLs as inlineData, never fileData", () => {
    const out = toGeminiContent({
      role: "user",
      content: "",
      images: ["data:image/png;base64,iVBORw0KGgo="],
    });
    expect(out.parts).toContainEqual({
      inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" },
    });
    expect(out.parts.some((p) => p.fileData)).toBe(false);
  });

  it("keeps the text part alongside the image part", () => {
    const out = toGeminiContent({
      role: "user",
      content: "what is this?",
      images: ["https://example.com/c.png"],
    });
    expect(out.parts[0]).toEqual({ text: "what is this?" });
    expect(out.parts).toHaveLength(2);
  });
});
