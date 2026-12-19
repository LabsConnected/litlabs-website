import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: vi.fn() } }));

import { buildProjectContextBlock, scrubSecretFileNames } from "./project-resolver";
import type { ResolvedStudioContext } from "./types";

/**
 * Walk2 D3 (2026-12-19): the project scanner's risk findings name
 * the secret files they flag, and buildProjectContextBlock injected
 * the scan summary into the model prompt verbatim — so LiTT learned
 * the name ".env" and repeated it in answers even after every file
 * listing hid it. The context block must carry the risk signal
 * without the secret file's name.
 */

describe("scrubSecretFileNames", () => {
  it("replaces secret file names and keeps the surrounding signal", () => {
    const out = scrubSecretFileNames(
      ".env appears to be tracked in git — may contain secrets; also .env.local and config/id_rsa and cert.pem",
    );
    expect(out).not.toContain(".env");
    expect(out).not.toContain("id_rsa");
    expect(out).not.toContain("cert.pem");
    expect(out).toContain("secret file appears to be tracked in git");
    expect(out).toContain("may contain secrets");
  });

  it("leaves committable templates and ordinary prose untouched", () => {
    const text = "Copy .env.example to get started; the environment uses a monkey wrench icon";
    expect(scrubSecretFileNames(text)).toBe(text);
  });
});

describe("buildProjectContextBlock — scan summary scrub", () => {
  it("surfaces the env risk without naming the secret file", () => {
    const ctx = {
      projectId: "proj-1",
      projectName: "Home",
      repositoryOwner: null,
      repositoryName: null,
      repositoryDefaultBranch: null,
      activeBranch: null,
      framework: null,
      scanStatus: "complete",
      scanSummary: {
        risks: [
          {
            id: "risk:env_committed:.env",
            severity: "critical",
            description: ".env appears to be tracked in git — may contain secrets",
            sourcePath: ".env",
          },
        ],
      },
      projectDescription: null,
      activeAgentSlug: "litt",
      activeAgentMode: "standard",
      agentInstanceId: null,
      capabilities: { connectionSummary: "none" },
    } as unknown as ResolvedStudioContext;

    const block = buildProjectContextBlock(ctx);
    expect(block).toContain("Scan Summary:");
    expect(block).toContain("may contain secrets");
    expect(block).toContain("critical");
    expect(block).not.toContain(".env");
    expect(block).not.toContain(".env.local");
  });
});
