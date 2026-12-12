/**
 * `matchesRepositoryAnalysisRequest` regression coverage.
 *
 * Live defect (2026-12-11): "Inspect my current CPU, RAM, GPU and storage
 * usage. ... Research current Ollama performance optimization techniques
 * ... recommend five improvements and provide verified citations." matched
 * REPO_ANALYSIS_REQUEST_RE's first alternative on "recommend five
 * improvements" alone, pre-grounding the run on repository files (profile,
 * status, root listing) and excluding real hardware/web evidence from ever
 * being gathered. The model then narrated a fabricated answer over
 * unrelated repo-file evidence. Fixed by excluding hardware/system-metric
 * requests that carry no actual repo-context anchor.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { matchesRepositoryAnalysisRequest } from "../agent-loop.js";

describe("matchesRepositoryAnalysisRequest", () => {
  it("does not treat the exact reported hardware/research prompt as repo analysis", () => {
    const prompt =
      "Act as my personal AI systems engineer. Inspect my current CPU, RAM, GPU and storage usage. " +
      "Identify your active model, execution provider and available tools. " +
      "Research current Ollama performance optimization techniques relevant to my hardware. " +
      "Open three credible sources, compare findings against my system, recommend five improvements " +
      "and provide verified citations. Do not modify anything.";
    assert.equal(matchesRepositoryAnalysisRequest(prompt), false);
  });

  it("does not treat a shorter hardware+research compound variant as repo analysis", () => {
    assert.equal(
      matchesRepositoryAnalysisRequest(
        "Check my GPU and RAM usage, then research how to speed up Ollama and recommend three improvements with sources.",
      ),
      false,
    );
  });

  it("still treats a genuine codebase-improvement request as repo analysis", () => {
    assert.equal(
      matchesRepositoryAnalysisRequest(
        "Analyze this repository's architecture and recommend five improvements for code quality.",
      ),
      true,
    );
  });

  it("still treats an explicit repo/codebase-quality request as repo analysis even with hardware wording", () => {
    // "cores" (HARDWARE_METRIC_RE) co-occurs with an explicit repo anchor —
    // the repo-context anchor must win, not the hardware exclusion.
    assert.equal(
      matchesRepositoryAnalysisRequest(
        "Review this codebase's build-parallelism use of CPU cores and recommend five improvements.",
      ),
      true,
    );
  });

  it("returns false for prompts that match neither alternative", () => {
    assert.equal(matchesRepositoryAnalysisRequest("What is the capital of France?"), false);
  });
});
