import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

/* ── Mocks ─────────────────────────────────────────────────────────── */

// Session is controlled per-test so we can act as user A, user B, or nobody.
const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({
  auth: (req: unknown) => authMock(req),
}));

// LiveKit server SDK: capture room creation, agent dispatch, and token
// issuance so tests can prove a rejected request has NO side effects.
const createRoomMock = vi.fn(async (_opts: Record<string, unknown>) => ({}));
const createDispatchMock = vi.fn(async (_room: string, _agent: string) => ({}));
const addGrantMock = vi.fn((_grant: Record<string, unknown>) => {});
const accessTokenCtorMock = vi.fn();

vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: class {
    createRoom = createRoomMock;
  },
  AgentDispatchClient: class {
    createDispatch = createDispatchMock;
  },
  AccessToken: class {
    constructor(apiKey: string, apiSecret: string, opts: Record<string, unknown>) {
      accessTokenCtorMock(apiKey, apiSecret, opts);
    }
    addGrant = addGrantMock;
    async toJwt() {
      return "fake-jwt";
    }
  },
}));

function postRequest(body: unknown) {
  return new NextRequest("http://localhost:3000/api/voice/livekit-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Room names as the legitimate client generates them:
// `litt-<userId>-<agentSlug>-<timestamp36>` (LiTTRealtimeSessionController).
const USER_A = "user_A";
const USER_B = "user_B";
const ROOM_A = `litt-${USER_A}-litt-mxyz123`;

describe("POST /api/voice/livekit-token room ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("LIVEKIT_URL", "wss://example.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_KEY", "test-key");
    vi.stubEnv("LIVEKIT_API_SECRET", "test-secret");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects user B asking for user A's room: 403, no token, no room creation, no dispatch", async () => {
    authMock.mockResolvedValue({ userId: USER_B });
    const { POST } = await import("./route");
    const res = await POST(postRequest({ roomName: ROOM_A }));

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.token).toBeUndefined();
    // The rejection must happen before every side effect.
    expect(createRoomMock).not.toHaveBeenCalled();
    expect(createDispatchMock).not.toHaveBeenCalled();
    expect(accessTokenCtorMock).not.toHaveBeenCalled();
  });

  it("rejects a room name outside the caller's namespace entirely", async () => {
    authMock.mockResolvedValue({ userId: USER_B });
    const { POST } = await import("./route");
    const res = await POST(postRequest({ roomName: "someone-elses-room" }));

    expect(res.status).toBe(403);
    expect(createRoomMock).not.toHaveBeenCalled();
    expect(createDispatchMock).not.toHaveBeenCalled();
    expect(accessTokenCtorMock).not.toHaveBeenCalled();
  });

  it("issues user A a token for their own room and dispatches the agent", async () => {
    authMock.mockResolvedValue({ userId: USER_A });
    const { POST } = await import("./route");
    const res = await POST(postRequest({ roomName: ROOM_A, agentId: "litt" }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.token).toBe("fake-jwt");
    expect(data.roomName).toBe(ROOM_A);
    expect(createRoomMock).toHaveBeenCalledTimes(1);
    expect(createRoomMock.mock.calls[0][0]).toMatchObject({ name: ROOM_A });
    expect(createDispatchMock).toHaveBeenCalledTimes(1);
    expect(createDispatchMock.mock.calls[0][0]).toBe(ROOM_A);
    expect(addGrantMock).toHaveBeenCalledTimes(1);
    expect(addGrantMock.mock.calls[0][0]).toMatchObject({
      room: ROOM_A,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
    });
  });

  it("generates a server-side room for the requester when no roomName is supplied", async () => {
    authMock.mockResolvedValue({ userId: USER_A });
    const { POST } = await import("./route");
    const res = await POST(postRequest({ agentId: "litt" }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.token).toBe("fake-jwt");
    expect(data.roomName).toMatch(new RegExp(`^litt-${USER_A}-litt-[a-z0-9]+$`));
    expect(createRoomMock).toHaveBeenCalledTimes(1);
    expect(createDispatchMock).toHaveBeenCalledTimes(1);
  });

  it("returns 401 without a session", async () => {
    authMock.mockResolvedValue(null);
    const { POST } = await import("./route");
    const res = await POST(postRequest({ roomName: ROOM_A }));

    expect(res.status).toBe(401);
    expect(createRoomMock).not.toHaveBeenCalled();
    expect(accessTokenCtorMock).not.toHaveBeenCalled();
  });

  it("returns 503 when LiveKit env is unconfigured", async () => {
    authMock.mockResolvedValue({ userId: USER_A });
    vi.stubEnv("LIVEKIT_URL", "");
    vi.stubEnv("LIVEKIT_API_KEY", "");
    vi.stubEnv("LIVEKIT_API_SECRET", "");
    const { POST } = await import("./route");
    const res = await POST(postRequest({}));

    expect(res.status).toBe(503);
    expect(createRoomMock).not.toHaveBeenCalled();
    expect(accessTokenCtorMock).not.toHaveBeenCalled();
  });
});
