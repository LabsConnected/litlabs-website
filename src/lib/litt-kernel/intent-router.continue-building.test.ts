import { describe, it, expect } from "vitest";
import { classifyIntent } from "@/lib/litt-kernel/intent-router";

/**
 * Regression test for a live Studio acceptance finding (release-completion
 * tranche, 2026-12-03).
 *
 * Bug: after a project's first build step, the follow-up prompt "Please
 * continue building the photographer portfolio site now." classified as
 * requiresExecution=false and fell through to the V1 text-only lane.
 * The model then replied "Since I can't write to the workspace directly
 * on this turn, let me know when you're ready…" — narration, not a
 * mutation — while credits were still charged and the turn completed
 * with no files written.
 *
 * Root cause: the build-artifact pattern's verb list
 * (`\b(build|create|make|generate|scaffold|set up|gimme)\b`) matches
 * only the bare verb form. `\bbuild\b` does not match "building" — the
 * word boundary after "d" fails because "building"'s next character
 * ("i") is itself a word character — so the common continuation
 * phrasing "continue building …" / "keep building …" / "finish
 * building …" named a real site artifact (portfolio/site/website) but
 * matched no mutation verb and fell through to a non-execution mode,
 * exactly the "silently chatting instead of a false success" failure
 * this file's sibling classifier bugs already document.
 *
 * Expected: continuation phrasing ("continue/keep/resume/finish
 * building/editing/working on" + a site artifact noun) classifies as
 * "build" with requiresExecution=true; unrelated uses of "continue" or
 * "building" (no site artifact, or a question) stay out of the
 * execution lane.
 */
describe("continue-building prompts — execution routing (live Studio finding, 2026-12-03)", () => {
  const CASES: Array<{ msg: string; note: string }> = [
    { msg: "Please continue building the photographer portfolio site now.", note: "live-reproduced bug, exact wording" },
    { msg: "Continue building the website.", note: "bare continue + building + website" },
    { msg: "Keep building the landing page.", note: "keep + building + landing page" },
    { msg: "Resume building my portfolio site.", note: "resume + building + portfolio site" },
    { msg: "Finish building the homepage.", note: "finish + building + homepage" },
    { msg: "Go ahead and keep working on the site.", note: "keep working on + site" },
  ];

  for (const { msg, note } of CASES) {
    it(`classifies "${msg}" as build + requiresExecution (${note})`, () => {
      const result = classifyIntent(msg, { hasProject: true });
      expect(result.mode).toBe("build");
      expect(result.requiresExecution).toBe(true);
      expect(result.requiresProject).toBe(true);
    });
  }

  const NEGATIVES: Array<{ msg: string; note: string }> = [
    { msg: "How do I continue building a career in photography?", note: "unrelated 'continue building', question form, no site artifact" },
    { msg: "What does 'continue building' mean in this context?", note: "question about the phrase itself" },
  ];

  for (const { msg, note } of NEGATIVES) {
    it(`does not route "${msg}" to execution (${note})`, () => {
      const result = classifyIntent(msg, { hasProject: true });
      expect(result.requiresExecution).toBe(false);
    });
  }
});
