import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { createHmac } from "crypto";

/* ── Mocks ─────────────────────────────────────────────────────────── */

const authMock = vi.fn(
  async (_req: unknown) => ({ userId: "user_123" as string | null }),
);
vi.mock("@/lib/auth", () => ({
  auth: (req: unknown) => authMock(req),
}));

/* ── Fixtures ──────────────────────────────────────────────────────── */

const API_KEY = "inworld-test-key-DO-NOT-LEAK-0123456789";
const API_KEY_B64 = Buffer.from(API_KEY, "utf-8").toString("base64");
const SECRET = "voice-auth-secret-for-tests-0123456789abcdef";

function getRequest() {
  return new NextRequest("http://localhost:3000/api/voice/token");
}

describe("GET /api/voice/token — key-leak regression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ userId: "user_123" });
    vi.stubEnv("INWORLD_API_KEY", API_KEY);
    vi.stubEnv("INWORLD_LITT_VOICE", "litt-voice-id");
    vi.stubEnv("INWORLD_SPARK_VOICE", "spark-voice-id");
    vi.stubEnv("VOICE_WS_URL", "wss://voice.example.test/voice");
    vi.stubEnv("VOICE_AUTH_SECRET", SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("mints a token whose payload contains only sub/iat/exp", async () => {
    const { GET } = await import("./route");
    const res = await GET(getRequest());

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.configured).toBe(true);
    expect(typeof data.token).toBe("string");

    const [encoded] = (data.token as string).split(".");
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as Record<string, unknown>;

    expect(Object.keys(payload).sort()).toEqual(["exp", "iat", "sub"]);
    expect(payload.sub).toBe("user_123");
    expect(typeof payload.iat).toBe("number");
    expect(typeof payload.exp).toBe("number");
    expect((payload.exp as number) - (payload.iat as number)).toBe(180);
    expect(data.expiresAt).toBe((payload.exp as number) * 1000);
  });

  it("never exposes the Inworld key — raw or base64 — anywhere in the response", async () => {
    const { GET } = await import("./route");
    const res = await GET(getRequest());
    const text = await res.text();

    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(API_KEY_B64);
    // The old payload field name must not reappear either.
    expect(text).not.toContain('"key"');
  });

  it("signs the token with VOICE_AUTH_SECRET (voice-server compatible)", async () => {
    const { GET } = await import("./route");
    const res = await GET(getRequest());
    const data = await res.json();

    const [encoded, sig] = (data.token as string).split(".");
    const expected = createHmac("sha256", SECRET)
      .update(encoded)
      .digest("base64url");
    expect(sig).toBe(expected);
  });

  it("rejects unauthenticated callers with 401", async () => {
    authMock.mockResolvedValue({ userId: null });
    const { GET } = await import("./route");
    const res = await GET(getRequest());

    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(API_KEY_B64);
  });
});
