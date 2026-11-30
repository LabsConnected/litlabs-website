import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  userId: "user-123" as string | null,
  prefs: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ userId: mocks.userId, clerkId: mocks.userId })),
}));

vi.mock("@/lib/rate-limiter", () => ({
  withRateLimit: (handler: (request: NextRequest) => Promise<Response>) => handler,
}));

vi.mock("@/lib/user-db", () => ({
  getUserByClerkId: vi.fn(async () =>
    mocks.userId && mocks.userId !== "user-no-row"
      ? { id: "db-user-123", clerk_id: mocks.userId }
      : null,
  ),
  getUserPreferences: vi.fn(async () => mocks.prefs),
  upsertUserPreferences: vi.fn(async (_userId: string, updates: Record<string, unknown>) => {
    mocks.prefs = { ...(mocks.prefs ?? {}), ...updates };
    return mocks.prefs;
  }),
}));

import { GET, PUT } from "./route";

function getRequest() {
  return new NextRequest("https://www.litlabs.net/api/settings/model-default");
}

function putRequest(body: unknown) {
  return new NextRequest("https://www.litlabs.net/api/settings/model-default", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("GET/PUT /api/settings/model-default", () => {
  beforeEach(() => {
    mocks.userId = "user-123";
    mocks.prefs = null;
  });

  it("401s when signed out", async () => {
    mocks.userId = null;
    const res = await GET(getRequest());
    expect(res.status).toBe(401);
  });

  it("returns null when no model default has ever been saved", async () => {
    const res = await GET(getRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ modelDefault: null, accountId: "user-123" });
  });

  it("rejects an invalid routingMode", async () => {
    const res = await PUT(putRequest({ routingMode: "bogus", selectedModel: null }));
    expect(res.status).toBe(400);
  });

  it("rejects a non-string, non-null selectedModel", async () => {
    const res = await PUT(putRequest({ routingMode: "fixed", selectedModel: 7 }));
    expect(res.status).toBe(400);
  });

  it("saves then reads back the model default", async () => {
    const putRes = await PUT(
      putRequest({ routingMode: "fixed", selectedModel: "ollama:litt-builder:8k" }),
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.modelDefault).toEqual({
      routingMode: "fixed",
      selectedModel: "ollama:litt-builder:8k",
    });

    const getRes = await GET(getRequest());
    const getBody = await getRes.json();
    expect(getBody.modelDefault).toEqual({
      routingMode: "fixed",
      selectedModel: "ollama:litt-builder:8k",
    });
  });

  it("merges into agent_settings without clobbering unrelated keys", async () => {
    mocks.prefs = { agent_settings: { defaultAgent: "studio-main", responseStyle: "concise" } };

    await PUT(putRequest({ routingMode: "auto", selectedModel: null }));

    expect(mocks.prefs?.agent_settings).toMatchObject({
      defaultAgent: "studio-main",
      responseStyle: "concise",
      modelDefault: { routingMode: "auto", selectedModel: null },
    });
  });

  it("404s a PUT when the clerk user has no provisioned db row", async () => {
    mocks.userId = "user-no-row";
    const res = await PUT(putRequest({ routingMode: "fixed", selectedModel: null }));
    expect(res.status).toBe(404);
  });
});
