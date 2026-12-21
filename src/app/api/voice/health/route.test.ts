import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/* ── Mocks ─────────────────────────────────────────────────────────── */

const authMock = vi.fn(
  async (_req: unknown) => ({ userId: "user_123" as string | null }),
);
vi.mock("@/lib/auth", () => ({
  auth: (req: unknown) => authMock(req),
}));

vi.mock("@/lib/terminal-url", () => ({
  getVoiceServerUrl: () => "",
}));

// Spy on the shared token helper so the test can decode exactly what
// the health route minted and prove the payload carries no key.
const mintedTokens: string[] = [];
vi.mock("@/lib/voice/voice-token", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/voice/voice-token")>();
  return {
    ...actual,
    mintVoiceToken: (
      ...args: Parameters<typeof actual.mintVoiceToken>
    ) => {
      const minted = actual.mintVoiceToken(...args);
      mintedTokens.push(minted.token);
      return minted;
    },
  };
});

/* ── Fixtures ──────────────────────────────────────────────────────── */

const API_KEY = "inworld-test-key-DO-NOT-LEAK-0123456789";
const API_KEY_B64 = Buffer.from(API_KEY, "utf-8").toString("base64");
const SECRET = "voice-auth-secret-for-tests-0123456789abcdef";

function getRequest() {
  return new NextRequest("http://localhost:3000/api/voice/health");
}

describe("GET /api/voice/health — key-leak regression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mintedTokens.length = 0;
    authMock.mockResolvedValue({ userId: "user_123" });
    vi.stubEnv("INWORLD_API_KEY", API_KEY);
    vi.stubEnv("INWORLD_LITT_VOICE", "litt-voice-id");
    vi.stubEnv("INWORLD_SPARK_VOICE", "spark-voice-id");
    vi.stubEnv("VOICE_AUTH_SECRET", SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports healthy and signs a payload containing only sub/iat/exp", async () => {
    const { GET } = await import("./route");
    const res = await GET(getRequest());

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.configured).toBe(true);
    expect(data.tokenService).toBe("healthy");
    expect(data.available).toBe(true);

    // The route exercised the real signing path exactly once.
    expect(mintedTokens).toHaveLength(1);
    const [encoded] = mintedTokens[0].split(".");
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "sub"]);
    expect(payload.sub).toBe("user_123");
    expect(mintedTokens[0]).not.toContain(API_KEY);
    expect(mintedTokens[0]).not.toContain(API_KEY_B64);
  });

  it("never exposes the Inworld key — raw or base64 — in the response", async () => {
    const { GET } = await import("./route");
    const res = await GET(getRequest());
    const text = await res.text();

    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(API_KEY_B64);
  });

  it("rejects unauthenticated callers with 401", async () => {
    authMock.mockResolvedValue({ userId: null });
    const { GET } = await import("./route");
    const res = await GET(getRequest());

    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(API_KEY_B64);
    expect(mintedTokens).toHaveLength(0);
  });
});
