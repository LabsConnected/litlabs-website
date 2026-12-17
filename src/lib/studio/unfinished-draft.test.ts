// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import {
  UNFINISHED_DRAFT_MARKER_PATH,
  buildUnfinishedDraftMarker,
  syncUnfinishedDraftMarker,
  parseUnfinishedDraftMarker,
} from "./unfinished-draft";

function stubTransport() {
  return {
    writeFile: vi.fn(async () => ({ saved: true })),
    deleteFile: vi.fn(async () => ({ deleted: true })),
  };
}

describe("syncUnfinishedDraftMarker", () => {
  it("writes the marker when a mutating run fails", async () => {
    const transport = stubTransport();
    await syncUnfinishedDraftMarker(transport, {
      status: "failed",
      mutated: true,
      reason: "Task timed out at the turn limit",
    });
    expect(transport.writeFile).toHaveBeenCalledTimes(1);
    const [path, content] = transport.writeFile.mock.calls[0] as unknown as [string, string];
    expect(path).toBe(UNFINISHED_DRAFT_MARKER_PATH);
    const marker = parseUnfinishedDraftMarker(content);
    expect(marker?.reason).toBe("Task timed out at the turn limit");
    expect(marker?.failedAt).toBeTruthy();
  });

  it("writes the marker when a mutating run is stopped", async () => {
    const transport = stubTransport();
    await syncUnfinishedDraftMarker(transport, {
      status: "cancelled",
      mutated: true,
      reason: "Task cancelled by user",
    });
    expect(transport.writeFile).toHaveBeenCalledTimes(1);
    expect(transport.deleteFile).not.toHaveBeenCalled();
  });

  it("leaves no marker when a failed run changed nothing", async () => {
    const transport = stubTransport();
    await syncUnfinishedDraftMarker(transport, {
      status: "failed",
      mutated: false,
      reason: "provider down",
    });
    expect(transport.writeFile).not.toHaveBeenCalled();
    expect(transport.deleteFile).not.toHaveBeenCalled();
  });

  it("clears the marker when a run completes", async () => {
    const transport = stubTransport();
    await syncUnfinishedDraftMarker(transport, {
      status: "completed",
      mutated: true,
      reason: "",
    });
    expect(transport.deleteFile).toHaveBeenCalledWith(UNFINISHED_DRAFT_MARKER_PATH);
    expect(transport.writeFile).not.toHaveBeenCalled();
  });

  it("never throws when the transport fails", async () => {
    const transport = {
      writeFile: vi.fn(async () => {
        throw new Error("ws-files down");
      }),
      deleteFile: vi.fn(async () => {
        throw new Error("ws-files down");
      }),
    };
    await expect(
      syncUnfinishedDraftMarker(transport, { status: "failed", mutated: true, reason: "x" }),
    ).resolves.toBeUndefined();
    await expect(
      syncUnfinishedDraftMarker(transport, { status: "completed", mutated: true, reason: "" }),
    ).resolves.toBeUndefined();
  });
});

describe("marker shape", () => {
  it("builds and parses a marker, and rejects malformed content", () => {
    const marker = buildUnfinishedDraftMarker("boom", new Date("2026-12-17T19:00:00.000Z"));
    expect(marker).toEqual({ failedAt: "2026-12-17T19:00:00.000Z", reason: "boom" });
    expect(parseUnfinishedDraftMarker(JSON.stringify(marker))).toEqual(marker);
    expect(parseUnfinishedDraftMarker(null)).toBeNull();
    expect(parseUnfinishedDraftMarker("not json")).toBeNull();
    expect(parseUnfinishedDraftMarker("{}")).toBeNull();
  });
});
