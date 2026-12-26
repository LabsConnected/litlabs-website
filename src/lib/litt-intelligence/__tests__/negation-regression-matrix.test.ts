import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
  upsertCapability: vi.fn().mockResolvedValue(true),
  logConnectorAction: vi.fn().mockResolvedValue(undefined),
}));

import { deterministicComposeResponse } from "../llm-tool-calling";
import { isTextOnlyEditRequest } from "../agent-loop-v2";
import { isBlockedInTextOnlyEditRun } from "../edit-scope";
import { detectToolIntent } from "../tool-executor";

const composeTools = [
  { id: "site.compose", name: "Compose Site", description: "x", parameters: {} },
] as never[];

const siteTools = [
  { id: "files.patch" },
  { id: "image.generate" },
  { id: "image.stock" },
  { id: "image.upscale" },
  { id: "project.insert_asset" },
];

describe("negation regression matrix — parked P0-4 P1 cases", () => {
  it('build request with "don\'t have a website" phrasing must not veto compose fallback', () => {
    const messages = [
      {
        role: "user",
        content: "We don't have a website yet. Can you build one for my bakery in Spring Lake?",
      },
    ] as never[];
    const result = deterministicComposeResponse(messages, composeTools);
    expect(result).not.toBeNull();
    expect((result as { toolCalls?: Array<{ toolId: string }> }).toolCalls?.[0]?.toolId).toBe(
      "site.compose",
    );
  });

  it("a pure negated build is not turned into a compose plan", () => {
    for (const content of [
      "Don't build me a website right now.",
      "Do not create a site.",
      "We don't have a website yet.",
    ]) {
      expect(
        deterministicComposeResponse([{ role: "user", content }] as never[], composeTools),
      ).toBeNull();
    }
  });

  it('"don\'t generate any photos" must withhold image tools', () => {
    const request = "Don't generate any photos — just fix the headline";
    expect(isTextOnlyEditRequest(request)).toBe(true);
    const offered = siteTools.filter(
      (tool) => !(isTextOnlyEditRequest(request) && isBlockedInTextOnlyEditRun(tool)),
    );
    const ids = offered.map((t) => t.id);
    expect(ids).toContain("files.patch");
    expect(ids).not.toContain("image.generate");
    expect(ids).not.toContain("image.stock");
    expect(ids).not.toContain("image.upscale");
    expect(ids).not.toContain("project.insert_asset");
  });

  it("withholds image tools on a build-shaped request that forbids photos", () => {
    const request = "Build a website for my bakery, but don't generate any photos";
    expect(isTextOnlyEditRequest(request)).toBe(true);
    const offered = siteTools.filter(
      (tool) => !(isTextOnlyEditRequest(request) && isBlockedInTextOnlyEditRun(tool)),
    );
    const ids = offered.map((t) => t.id);
    expect(ids).toContain("files.patch");
    expect(ids).not.toContain("image.generate");
    expect(ids).not.toContain("image.stock");
    expect(ids).not.toContain("image.upscale");
    expect(ids).not.toContain("project.insert_asset");
  });

  it("control: a positive photo request keeps the image tools", () => {
    expect(isTextOnlyEditRequest("Generate a photo of a puppy for the hero")).toBe(false);
    expect(isBlockedInTextOnlyEditRun({ id: "image.generate" })).toBe(true);
  });
});

describe("negation regression matrix — Dec 25 video cases", () => {
  it("store hours question does not route to the weather tool", () => {
    const intent = detectToolIntent("What are Best Buy's hours today?");
    expect(intent?.tool).not.toBe("weather");
  });

  it("weather follow-up still routes to weather", () => {
    const intent = detectToolIntent("What's the weather in Grand Haven?");
    expect(intent?.tool).toBe("weather");
  });

  it("canned project status question does not trigger the deterministic compose plan", () => {
    const messages = [
      { role: "user", content: "What is the status of my project?" },
    ] as never[];
    expect(deterministicComposeResponse(messages, composeTools)).toBeNull();
  });
});
