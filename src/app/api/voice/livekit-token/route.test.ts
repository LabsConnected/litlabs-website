// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  createRoom: vi.fn(),
  createDispatch: vi.fn(),
  addGrant: vi.fn(),
  toJwt: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));

vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: vi.fn().mockImplementation(() => ({
    createRoom: mocks.createRoom,
  })),
  AgentDispatchClient: vi.fn().mockImplementation(() => ({
    createDispatch: mocks.createDispatch,
  })),
  AccessToken: vi.fn().mockImplementation(() => ({
    addGrant: mocks.addGrant,
    toJwt: mocks.toJwt,
  })),
}));

import { POST } from "./route";

function request(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/voice/livekit-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/voice/livekit-token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.LIVEKIT_API_KEY = "test-key";
    process.env.LIVEKIT_API_SECRET = "test-secret";
    process.env.LIVEKIT_URL = "wss://example.livekit.cloud";
    mocks.auth.mockResolvedValue({ userId: "user-one" });
    mocks.createRoom.mockResolvedValue({});
    mocks.createDispatch.mockResolvedValue({});
    mocks.toJwt.mockResolvedValue("signed.jwt.token");
  });

  it("rejects unauthenticated requests", async () => {
    mocks.auth.mockResolvedValue({ userId: null });

    const response = await POST(request({}));

    expect(response.status).toBe(401);
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it("generates the caller's own deterministic room when no roomName is supplied", async () => {
    const response = await POST(request({ agentId: "assistant" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.roomName).toMatch(/^litt-user-one-assistant-/);
    expect(mocks.createRoom).toHaveBeenCalledWith(
      expect.objectContaining({ name: body.roomName }),
    );
  });

  it("honors a caller-supplied roomName that belongs to the caller", async () => {
    const response = await POST(
      request({ roomName: "litt-user-one-assistant-existing" }),
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.roomName).toBe("litt-user-one-assistant-existing");
  });

  it("rejects a roomName belonging to a different user (room-hijack attempt)", async () => {
    const response = await POST(
      request({ roomName: "litt-victim-user-assistant-abc123" }),
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toMatch(/forbidden/i);
    expect(mocks.createRoom).not.toHaveBeenCalled();
    expect(mocks.toJwt).not.toHaveBeenCalled();
  });

  it("rejects a roomName that merely shares a prefix with the caller's own id", async () => {
    // session userId "user-one" must not let the caller claim rooms for a
    // different user whose id happens to start the same way, e.g. "user-one2".
    const response = await POST(
      request({ roomName: "litt-user-one2-assistant-abc123" }),
    );

    expect(response.status).toBe(403);
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it("rejects an arbitrary non-litt room name", async () => {
    const response = await POST(request({ roomName: "someone-elses-private-room" }));

    expect(response.status).toBe(403);
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });

  it("ignores a non-string roomName instead of coercing or trusting it", async () => {
    const response = await POST(request({ roomName: { $ne: null } }));
    const body = await response.json();

    // A non-string body value is neither validated as the caller's own room
    // nor passed through to LiveKit — it falls back to the same safe,
    // server-generated name as an absent roomName.
    expect(response.status).toBe(200);
    expect(body.roomName).toMatch(/^litt-user-one-default-/);
  });

  it("falls back to a generated room when roomName is an empty string", async () => {
    const response = await POST(request({ roomName: "" }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.roomName).toMatch(/^litt-user-one-default-/);
  });

  it("treats the anon placeholder room name as untrusted for an authenticated user", async () => {
    // A client that doesn't yet know the real userId might still guess
    // "litt-anon-...". It must never be honored for an authenticated
    // session that has a real, different userId.
    const response = await POST(request({ roomName: "litt-anon-default-abc123" }));

    expect(response.status).toBe(403);
    expect(mocks.createRoom).not.toHaveBeenCalled();
  });
});
