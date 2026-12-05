/**
 * Design-spec flow — the agent loop's bridge to the persisted
 * project design specification (Design Intelligence Tranche 1).
 *
 * Two jobs:
 * - `designSpecPromptForRun`: at quality-session start, load the
 *   project's spec; on a first FULL build with no spec yet, derive
 *   one from the selected topic pack + business profile and persist
 *   it. Returns the prompt text (spec block + design contract block)
 *   the caller appends to the system prompt. Follow-up edit runs load
 *   the SAME spec — that is the Priority 6 hook: edits preserve the
 *   recorded design decisions instead of re-inferring them.
 * - `loadProjectDesignSpec`: the settlement checks' read path (the
 *   header judge needs the recorded nav pattern).
 *
 * Everything degrades to "no spec" on any failure — a missing
 * Supabase, an unowned project, a read error — because the spec is an
 * enhancement to the run, never a new way for a run to break. All
 * server modules are imported dynamically so unit tests of the loop
 * (which never configure Supabase) are untouched.
 */

import {
  buildDesignSpecPromptBlock,
  deriveDesignSpec,
  type ProjectDesignSpec,
} from "@/lib/design-spec";
import type { QualityTaskScope } from "./quality-loop";

/** Scopes where design guidance does not belong in the prompt. */
const PROMPT_EXCLUDED_SCOPES: ReadonlySet<QualityTaskScope> = new Set([
  "inspection",
  "media",
  "deploy",
]);

/** Load a project's persisted design spec, or null. Never throws. */
export async function loadProjectDesignSpec(
  projectId: string | undefined,
  userId: string | undefined,
): Promise<ProjectDesignSpec | null> {
  try {
    if (!projectId || !userId) return null;
    const { getDesignSpecForProject } = await import("@/lib/design-spec-server");
    return await getDesignSpecForProject(projectId, userId);
  } catch {
    return null;
  }
}

/**
 * The design prompt text for one run ("" when no spec applies).
 * Derives + persists a spec on a project's first full build.
 */
export async function designSpecPromptForRun(args: {
  projectId?: string;
  userId?: string;
  taskScope: QualityTaskScope;
  userRequest: string;
}): Promise<string> {
  try {
    if (!args.projectId || !args.userId) return "";
    if (PROMPT_EXCLUDED_SCOPES.has(args.taskScope)) return "";

    let spec = await loadProjectDesignSpec(args.projectId, args.userId);

    if (!spec && args.taskScope === "full") {
      const { selectTopicPack } = await import("./topic-packs/index");
      const { getBusinessProfile } = await import("@/lib/business-profile-server");
      const { saveDesignSpecForProject } = await import("@/lib/design-spec-server");
      const selection = selectTopicPack(args.userRequest);
      const profile = await getBusinessProfile({
        userId: args.userId,
        projectId: args.projectId,
      }).catch(() => null);
      const derived = deriveDesignSpec({
        pack: selection?.pack ?? null,
        businessProfile: profile,
      });
      const saved = await saveDesignSpecForProject(
        args.projectId,
        args.userId,
        derived,
      ).catch(() => null);
      spec = saved?.spec ?? derived;
    }

    if (!spec) return "";
    const block = buildDesignSpecPromptBlock(spec);
    if (!block) return "";
    const { buildDesignContractPromptBlock } = await import("./design-contract");
    return `\n\n${block}\n\n${buildDesignContractPromptBlock(spec.navPattern)}`;
  } catch {
    return "";
  }
}
