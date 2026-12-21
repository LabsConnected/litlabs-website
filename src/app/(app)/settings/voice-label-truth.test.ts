import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Truth-in-labels regression tests for the Settings surface.
// The settings page used to tell three lies about voice:
//   1. Config hints said "in Vercel env" — production runs on Railway.
//   2. The AI-models card advertised "Groq Whisper" transcription —
//      /api/media/transcribe runs Gemini (gemini-3.5-flash).
//   3. The LiveKit block claimed LiveKit is "the preferred transport
//      for Studio voice sessions" — it is a separate feature's
//      transport; Studio voice is the browser's built-in speech.
// A fourth lie joined the list later: the page presented a hosted
// cloud voice provider as the Studio voice engine, with a status
// block and a proxy connection test. That provider was removed from
// the product entirely (Larry, 2026-12-20) — its name must not
// reappear on this surface.
// These tests scan the settings sources so the lies cannot creep back.

const settingsDir = __dirname;
const pageSource = readFileSync(path.join(settingsDir, "page.tsx"), "utf8");
const cardSource = readFileSync(
  path.join(settingsDir, "VoicePreferencesCard.tsx"),
  "utf8",
);
const settingsSurface = `${pageSource}\n${cardSource}`;

describe("settings voice labels tell the truth", () => {
  it("never points operators at Vercel env (production is Railway)", () => {
    expect(settingsSurface).not.toContain("Vercel env");
    expect(pageSource).toContain("Railway");
  });

  it("names the real transcription provider (Gemini), not Groq Whisper", () => {
    expect(settingsSurface).not.toContain("Groq Whisper");
    expect(pageSource).toContain("gemini-3.5-flash");
  });

  it("never claims LiveKit is the Studio voice transport", () => {
    expect(settingsSurface).not.toContain(
      "preferred transport for Studio voice sessions",
    );
    expect(settingsSurface).not.toContain("preferred realtime transport");
  });

  it("never names the removed cloud voice provider (Larry, 2026-12-20)", () => {
    expect(settingsSurface.toLowerCase()).not.toContain("inworld");
  });
});
