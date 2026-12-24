import { describe, expect, it, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LiveKitAudioTransport } from "./LiveKitAudioTransport";
import { resolveLiveRoomName } from "./LiTTRealtimeSessionController";

// P0-2 companion: when the client does not know the userId it must omit
// roomName so the token route server-generates a room in the caller's own
// namespace. A litt-anon-… fallback would be rejected 403 by the route's
// ownership check.
describe("LiveKitAudioTransport roomName omission", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("omits roomName from the token request when none is supplied", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "stop here" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const transport = new LiveKitAudioTransport();
    await transport.connect({ agentId: "default" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body).not.toHaveProperty("roomName");
    expect(body.agentId).toBe("default");
  });

  it("sends the caller-supplied roomName when one is supplied", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "stop here" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const transport = new LiveKitAudioTransport();
    await transport.connect({ roomName: "litt-user-1-default-abc" });

    const body = JSON.parse(fetchMock.mock.calls[0]?.[1]?.body as string);
    expect(body.roomName).toBe("litt-user-1-default-abc");
  });

  it("controller never generates a litt-anon room name", () => {
    const source = readFileSync(
      join(__dirname, "LiTTRealtimeSessionController.ts"),
      "utf8",
    );
    expect(source).not.toContain('|| "anon"');
    expect(source).not.toContain("litt-anon");
    expect(source).not.toContain("litt-unknown");
  });
});

// PR #1367 round 1: CommandStudio's live context substitutes
// userId ?? "unknown" when the Clerk client ID is unavailable. That
// placeholder passed the controller's truthiness check and produced a
// litt-unknown-… room the token route rejects 403 despite a valid
// session. Placeholder IDs must be treated as absent.
describe("resolveLiveRoomName placeholder handling", () => {
  it.each([
    "unknown",
    "Unknown",
    " unknown ",
    "anon",
    "anonymous",
    "anonymous-dev",
    "",
    "   ",
    null,
    undefined,
  ])("omits roomName for placeholder/absent userId %j", (userId) => {
    expect(resolveLiveRoomName(userId, "litt", 1234567890)).toBeUndefined();
  });

  it("sends an own-prefixed room for a real userId", () => {
    const room = resolveLiveRoomName("user_2abcXYZ", "litt", 1234567890);
    expect(room).toMatch(/^litt-user_2abcXYZ-litt-[0-9a-z]+$/);
  });

  it("defaults the agent slug when none is supplied", () => {
    expect(resolveLiveRoomName("user_2abcXYZ", undefined, 36)).toBe(
      "litt-user_2abcXYZ-default-10",
    );
  });

  it("never generates litt-anon or litt-unknown rooms", () => {
    for (const userId of ["unknown", "anon", "anonymous", "anonymous-dev"]) {
      const room = resolveLiveRoomName(userId, "litt", Date.now());
      expect(room).toBeUndefined();
    }
  });
});
