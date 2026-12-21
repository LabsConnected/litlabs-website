import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// Inworld removal contract (Larry, 2026-12-20: "get rid of it
// completely"). Studio chat voice moved to the browser's built-in
// speech on 2026-12-11; the hosted cloud voice provider was then
// removed from the codebase entirely — hook, token route, voice
// server, env vars — after its token route was found embedding the
// provider API key in a client-visible payload.
//
// These scans pin the removal so the stack cannot creep back: if a
// future change reintroduces the provider into a live surface, this
// suite fails before the leak class can return with it.

const repoRoot = path.resolve(__dirname, "../../..");

function readRepoFile(rel: string): string {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

describe("the removed cloud voice provider stays removed", () => {
  it("has no token route — /api/voice/token does not exist", () => {
    expect(
      existsSync(path.join(repoRoot, "src/app/api/voice/token/route.ts")),
    ).toBe(false);
  });

  it("has no dormant session hook", () => {
    expect(
      existsSync(
        path.join(repoRoot, "src/features/voice/hooks/useInworldSession.ts"),
      ),
    ).toBe(false);
  });

  it("has no voice-server directory", () => {
    expect(existsSync(path.join(repoRoot, "voice-server"))).toBe(false);
  });

  it("is named nowhere in the live voice surfaces or env contract", () => {
    const liveSurfaces = [
      "src/app/(app)/studio/context/VoiceSessionContext.tsx",
      "src/app/api/voice/health/route.ts",
      "src/app/(app)/settings/page.tsx",
      "src/app/api/connections/route.ts",
      "src/lib/env.ts",
      ".env.example",
    ];
    for (const rel of liveSurfaces) {
      expect(readRepoFile(rel).toLowerCase(), rel).not.toContain("inworld");
    }
  });

  it("keeps the live provider wired to the browser voice path", () => {
    const provider = readRepoFile(
      "src/app/(app)/studio/context/VoiceSessionContext.tsx",
    );
    // The live path: Web Speech recognition + speechSynthesis helpers.
    expect(provider).toContain("@/features/voice/lib/browser-voice");
    expect(provider).toContain("getSpeechRecognitionCtor");
    // And it mounts no second session hook of any kind.
    expect(provider).not.toContain("useInworldSession");
  });
});
