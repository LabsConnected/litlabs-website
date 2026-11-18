import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";

/**
 * Local Project Bridge hardening: applyPatch must pin the revision it
 * read via expectedSha256 so a concurrent local edit surfaces as a
 * truthful conflict instead of being silently clobbered.
 */

vi.mock("@/lib/projects/project-repository", () => ({
  verifyProjectWorkspace: vi.fn(async () => ({
    project: { sourceType: "local", localAiConsented: true },
    workspaceId: "ws_test",
    workspaceRoot: "/data/ws_test",
  })),
}));
vi.mock("@/lib/terminal-auth", () => ({
  createTerminalToken: vi.fn(() => ({ token: "t", expiresAt: Date.now() + 60_000 })),
}));
vi.mock("@/lib/terminal-url", () => ({
  getTerminalServerUrl: vi.fn(() => "https://terminal.test"),
}));

import { createWorkspaceTransport } from "@/lib/litt-intelligence/workspace-transport";

const realFetch = globalThis.fetch;
const FILE_CONTENT = "line one\nline two\nline three\n";
const FILE_SHA = createHash("sha256").update(FILE_CONTENT, "utf-8").digest("hex");

let writeBodies: Array<Record<string, unknown>> = [];
let readCount = 0;
let writeStatus = 200;
let writeErrorBody: unknown = null;

function stubFetch() {
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/ws-files/read")) {
      readCount++;
      return new Response(JSON.stringify({ content: FILE_CONTENT, size: FILE_CONTENT.length }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/ws-files/write")) {
      writeBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (writeStatus !== 200) {
        return new Response(JSON.stringify(writeErrorBody ?? { error: "conflict" }), {
          status: writeStatus, headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ saved: true }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/health")) return new Response("{}", { status: 200 });
    return new Response(JSON.stringify({ entries: [] }), { status: 200 });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  writeBodies = [];
  readCount = 0;
  writeStatus = 200;
  writeErrorBody = null;
  stubFetch();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("applyPatch CAS protection", () => {
  it("sends expectedSha256 of the raw read content on write", async () => {
    const transport = await createWorkspaceTransport("proj_test", "user_test");
    const result = await transport.applyPatch("file.txt", [
      { type: "search_replace", search: "line two", replace: "LINE TWO" },
    ]);
    expect(result.applied).toBe(true);
    expect(writeBodies).toHaveLength(1);
    expect(writeBodies[0].expectedSha256).toBe(FILE_SHA);
    expect(writeBodies[0].content).toContain("LINE TWO");
    // Raw content was read once for the patch — redaction must not
    // have altered the revision basis.
    expect(readCount).toBe(1);
  });

  it("surfaces a 409 revision conflict as a truthful retryable error", async () => {
    writeStatus = 409;
    writeErrorBody = { error: "Revision conflict", code: "REVISION_CONFLICT", currentSha256: "abc" };
    const transport = await createWorkspaceTransport("proj_test", "user_test");
    await expect(
      transport.applyPatch("file.txt", [{ type: "search_replace", search: "line two", replace: "X" }]),
    ).rejects.toThrow(/Revision conflict.*changed while the patch was being applied/i);
  });

  it("issues no write when the patch misses", async () => {
    const transport = await createWorkspaceTransport("proj_test", "user_test");
    await expect(
      transport.applyPatch("file.txt", [{ type: "search_replace", search: "not present anywhere", replace: "X" }]),
    ).rejects.toThrow(/not found/i);
    expect(writeBodies).toHaveLength(0);
  });
});

