/**
 * Identity context in the assembled prompt (Larry, 2026-12-18).
 *
 * The prompt builder is the shared layer for Studio chat, Studio voice
 * (same messages route / gemini adapter), and /api/litt/run. These
 * tests lock that the server-verified identity block assembled by
 * identity-context.ts actually lands in the system context the model
 * receives — on the first turn AND on follow-up turns, because the
 * block is composed per request, not injected once at session start.
 */

import { describe, it, expect } from "vitest";
import { buildPrompt } from "./prompt-builder";
import { buildRunContextFromStudio } from "./request-context";
import type { LiTTRunRequest, ResolvedRunContext } from "./types";
import type { ResolvedStudioContext } from "@/lib/studio";

const OWNER_BLOCK = [
  "SIGNED-IN USER (server-verified identity — this is who you are talking with):",
  "  Name: Larry Bol",
  "  Preferred name: Larry",
  "  Role: OWNER — this user is the owner and founder of LiTTree LabStudios, the platform you run on. He is not a customer.",
  "  Account email: larry@litlabs.example",
].join("\n");

function makeCtx(overrides: Partial<ResolvedRunContext> = {}): ResolvedRunContext {
  return {
    userId: "user_1",
    clerkId: "clerk_1",
    isAuthenticated: true,
    isAnonymousCompanion: false,
    isDev: false,
    mode: "studio",
    projectId: "proj_1",
    projectName: "Test Project",
    conversationId: "conv_1",
    project: null,
    capabilities: {},
    kernelCapabilities: [],
    history: [],
    memoryContext: "",
    ...overrides,
  };
}

describe("buildPrompt identity context", () => {
  it("(a) owner session: the assembled system context carries the owner identity block", () => {
    const ctx = makeCtx({ identityContext: OWNER_BLOCK });
    const req: LiTTRunRequest = { message: "Who am I?" };
    const built = buildPrompt(ctx, req, null);
    expect(built.systemPrompt).toContain("SIGNED-IN USER");
    expect(built.systemPrompt).toContain("Larry Bol");
    expect(built.systemPrompt).toContain("OWNER");
    expect(built.fullPrompt).toContain("Larry Bol");
  });

  it("(d) follow-up turn: identity is still in the context after prior turns", () => {
    const ctx = makeCtx({
      identityContext: OWNER_BLOCK,
      history: [
        { role: "user", content: "Who am I?" },
        { role: "assistant", content: "You are Larry Bol, owner of LiTTree LabStudios." },
        { role: "user", content: "And what is my role here?" },
      ],
    });
    const req: LiTTRunRequest = { message: "And what is my role here?" };
    const built = buildPrompt(ctx, req, null);
    // The follow-up's system context — not just the transcript — carries it.
    expect(built.systemPrompt).toContain("Larry Bol");
    expect(built.systemPrompt).toContain("owner and founder of LiTTree LabStudios");
    expect(built.fullPrompt).toContain("SIGNED-IN USER");
  });

  it("(c) no verified identity → no identity block in the assembled context", () => {
    const ctx = makeCtx({ identityContext: "" });
    const req: LiTTRunRequest = { message: "Who am I?" };
    const built = buildPrompt(ctx, req, null);
    expect(built.systemPrompt).not.toContain("SIGNED-IN USER");
    expect(built.fullPrompt).not.toContain("SIGNED-IN USER");
  });

  it("anonymous companion never receives an identity block", () => {
    const ctx = makeCtx({
      isAnonymousCompanion: true,
      isAuthenticated: false,
      userId: null,
      clerkId: null,
      identityContext: OWNER_BLOCK,
    });
    const req: LiTTRunRequest = { message: "what is this site" };
    const built = buildPrompt(ctx, req, null);
    expect(built.systemPrompt).toContain("Public Demo Mode");
    expect(built.systemPrompt).not.toContain("Larry Bol");
  });
});

describe("buildRunContextFromStudio identity pass-through", () => {
  const studioCtx = {
    projectId: "proj_1",
    projectName: "Test Project",
    projectDescription: null,
    repositoryProvider: null,
    repositoryOwner: null,
    repositoryName: null,
    repositoryDefaultBranch: null,
    activeBranch: null,
    framework: null,
    scanStatus: null,
    scanSummary: null,
    conversationId: "conv_1",
    capabilities: {
      repositoryConnected: false,
      terminalConnected: false,
      availableTools: [],
      connectionSummary: "",
    },
  } as unknown as ResolvedStudioContext;

  it("carries the route-resolved identity block into the run context", () => {
    const ctx = buildRunContextFromStudio({
      userId: "user_1",
      clerkId: "clerk_1",
      studioCtx,
      history: [],
      memoryContext: "",
      identityContext: OWNER_BLOCK,
    });
    expect(ctx.identityContext).toBe(OWNER_BLOCK);
  });

  it("defaults to no identity block when the caller resolved none", () => {
    const ctx = buildRunContextFromStudio({
      userId: "user_1",
      clerkId: "clerk_1",
      studioCtx,
      history: [],
      memoryContext: "",
    });
    expect(ctx.identityContext).toBe("");
  });
});
