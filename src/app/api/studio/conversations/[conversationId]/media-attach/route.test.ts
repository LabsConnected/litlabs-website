// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Media-attach route (FR-056 follow-on): the Media library's
 * "Add to chat" action. The route must attach ONLY an image the
 * caller verifiably owns in the conversation's bound project —
 * resolved through the Asset Lake's server-scoped read — and persist
 * it as a message record so it renders inline and survives refresh.
 * Cross-project and cross-account asset IDs fail closed, and another
 * account's conversation is a 404.
 */

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: any) => handler,
}));
vi.mock("@/lib/studio/conversation-service", () => ({
  getConversation: vi.fn(),
  insertMessage: vi.fn(),
}));
vi.mock("@/lib/assets/repository", () => ({
  listStudioAssets: vi.fn(),
}));
vi.mock("@/lib/studio/logger", () => ({ studioLog: vi.fn() }));

import { POST } from "./route";
import { auth } from "@/lib/auth";
import { getConversation, insertMessage } from "@/lib/studio/conversation-service";
import { listStudioAssets } from "@/lib/assets/repository";

const CONVERSATION = {
  id: "conv-1",
  ownerId: "user-1",
  projectId: "project-1",
  activeAgentSlug: "litt",
};

const PROJECT_IMAGE = {
  id: "project_asset:img-1",
  kind: "image",
  source: "uploaded",
  name: "test-photo.png",
  url: "https://r2.example/test-photo.png",
  metadata: { storedUrl: "images/test-photo.png" },
  visibility: "private",
  createdAt: "2026-12-05T00:00:00Z",
};

const PROJECT_VIDEO = {
  id: "project_asset:vid-1",
  kind: "video",
  source: "uploaded",
  name: "tour.mp4",
  url: "https://r2.example/tour.mp4",
  visibility: "private",
  createdAt: "2026-12-05T00:00:00Z",
};

function postReq(body: unknown) {
  return new NextRequest("http://localhost/api/studio/conversations/conv-1/media-attach", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function ctx() {
  return { params: Promise.resolve({ conversationId: "conv-1" }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(auth).mockResolvedValue({ userId: "user-1", clerkId: "clerk-1" } as any);
  vi.mocked(getConversation).mockResolvedValue(CONVERSATION as any);
  vi.mocked(listStudioAssets).mockResolvedValue({ assets: [PROJECT_IMAGE] as any, error: null });
  vi.mocked(insertMessage).mockResolvedValue({
    message: {
      id: "msg-1",
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "project-1",
      role: "assistant",
      content: "![test-photo.png](images/test-photo.png)",
      status: "completed",
    } as any,
    duplicate: false,
  });
});

describe("POST media-attach", () => {
  it("rejects an unauthenticated caller", async () => {
    vi.mocked(auth).mockResolvedValue({ userId: null, clerkId: null } as any);
    const res = await POST(postReq({ assetId: "project_asset:img-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(401);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("404s a conversation the caller does not own, attaching nothing", async () => {
    vi.mocked(getConversation).mockResolvedValue(null);
    const res = await POST(postReq({ assetId: "project_asset:img-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(404);
    expect(listStudioAssets).not.toHaveBeenCalled();
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("attaches an owned project image: persists the render markdown as a completed message", async () => {
    const res = await POST(postReq({ assetId: "project_asset:img-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.duplicate).toBe(false);
    expect(data.message.content).toBe("![test-photo.png](images/test-photo.png)");

    // The asset read is scoped to the caller + the CONVERSATION's
    // bound project — never a client-supplied project or URL.
    expect(listStudioAssets).toHaveBeenCalledWith(
      expect.objectContaining({ clerkId: "clerk-1", projectId: "project-1", scope: "project" }),
    );
    // Persistence is the message record itself: the markdown lands in
    // studio_conversation_messages, so a refresh re-renders the image.
    expect(insertMessage).toHaveBeenCalledWith({
      conversationId: "conv-1",
      ownerId: "user-1",
      projectId: "project-1",
      role: "assistant",
      agentSlug: "litt",
      content: "![test-photo.png](images/test-photo.png)",
      status: "completed",
      clientRequestId: "req-1",
    });
  });

  it("fails closed for an asset from another project (absent from this project's scoped list)", async () => {
    // listStudioAssets is mocked to this project's scope above; the
    // other project's ID never appears in it.
    const res = await POST(postReq({ assetId: "project_asset:other-project-img", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(404);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("fails closed for another account's asset (absent from the caller's scoped list)", async () => {
    vi.mocked(listStudioAssets).mockResolvedValue({ assets: [], error: null });
    const res = await POST(postReq({ assetId: "user_media:someone-elses-img", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(404);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("refuses a non-image asset with a plain 400, attaching nothing", async () => {
    vi.mocked(listStudioAssets).mockResolvedValue({ assets: [PROJECT_VIDEO] as any, error: null });
    const res = await POST(postReq({ assetId: "project_asset:vid-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toMatch(/only images/i);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("requires assetId and clientRequestId", async () => {
    const noAsset = await POST(postReq({ clientRequestId: "req-1" }), ctx());
    expect(noAsset.status).toBe(400);
    const noReqId = await POST(postReq({ assetId: "project_asset:img-1" }), ctx());
    expect(noReqId.status).toBe(400);
    expect(insertMessage).not.toHaveBeenCalled();
  });

  it("surfaces a duplicate attach as the same persisted message (idempotent retry)", async () => {
    vi.mocked(insertMessage).mockResolvedValue({
      message: { id: "msg-1", content: "![test-photo.png](images/test-photo.png)" } as any,
      duplicate: true,
    });
    const res = await POST(postReq({ assetId: "project_asset:img-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.duplicate).toBe(true);
    expect(data.message.id).toBe("msg-1");
  });

  it("500s honestly when the message insert fails", async () => {
    vi.mocked(insertMessage).mockResolvedValue({ message: null, duplicate: false, error: "db down" });
    const res = await POST(postReq({ assetId: "project_asset:img-1", clientRequestId: "req-1" }), ctx());
    expect(res.status).toBe(500);
  });
});
