/**
 * Text-only edit scope (Run 11 fix, 2026-12-21).
 *
 * The failure (production Run 11 on 91bf29c0, edit run 1bfd899a):
 * the user asked for a headline change — "Change the main headline
 * to: Spring Lake's happiest dogs start here". The approved plan
 * covered one file (index.html); the apply_patch landed and verified.
 * The model then proposed project.insert_asset — an image insertion
 * nobody asked for — and because project.insert_asset is (correctly)
 * NOT inside the ACC-07 build scope, it surfaced as a surprise
 * mid-run approval card. Denying it then killed the whole run (see
 * the approvals route's rejection settle), so a completed text edit
 * ended "Cancelled" with no closing message.
 *
 * The classification half lives in agent-loop-v2.ts beside the
 * placement-scope classifier it reuses (isTextOnlyEditRequest): a
 * request that is a targeted text edit — edit-shaped or carrying an
 * explicit no-image instruction — with no build shape and no image
 * work of its own. For such a run the agent loop
 *   - never OFFERS the image-placement tools,
 *   - REFUSES a placement call if the model emits one anyway
 *     (no checkpoint, no approval card, no execution — the refusal
 *     is fed back as a tool result so the model finishes the edit
 *     it was asked for), and
 *   - appends TEXT_ONLY_EDIT_PROMPT_NOTE to the system prompt.
 *
 * This mirrors deploy-intent.ts (ACC-03 / ACC-10): the same
 * offer-filter + execution-refusal + prompt-note shape, applied to
 * the image-placement family instead of mutations/deploys. Build
 * runs and image requests are untouched: the classifier requires an
 * edit shape AND the absence of any image-work signal, so a request
 * that asks for photos keeps the full catalog exactly as before.
 * The enrichment placement scope (enrichPlacementScopeForRequest)
 * is unchanged — it governs what the deterministic enrichment pass
 * may do behind a run; this module governs what the MODEL may
 * propose inside one.
 */

/**
 * The image-placement tools: the family that puts a NEW photo into
 * the project (fetch/generate one, then insert it as a project
 * asset). A text-only edit has no use for any of them. Deliberately
 * NOT in this set: media tools whose deliverable is the chat itself
 * (a user can ask for an image in chat without editing the site),
 * and files.* — the edit's own writes are the run's whole point.
 */
export const IMAGE_PLACEMENT_TOOL_IDS: ReadonlySet<string> = new Set([
  "project.insert_asset",
  "image.generate",
  "image.stock",
  "image.upscale",
]);

/** True when the tool places imagery into the project. */
export function isImagePlacementTool(tool: { id: string }): boolean {
  return IMAGE_PLACEMENT_TOOL_IDS.has(tool.id);
}

/** True when the tool must be withheld and refused in a text-only
 *  edit run (see isTextOnlyEditRequest in agent-loop-v2.ts). */
export function isBlockedInTextOnlyEditRun(tool: { id: string }): boolean {
  return isImagePlacementTool(tool);
}

/** The tool-result error fed back when a text-only edit run's model
 *  emits an image-placement call anyway. */
export function textOnlyEditRefusalError(toolId: string): string {
  return (
    `${toolId} refused: this request is a text-only edit — the user asked to change text ` +
    `and did not ask for any image work, so this run must not add, generate, fetch, or ` +
    `insert images. The text change the user asked for stands as it is. ` +
    `If the user wants image changes, they will ask for them separately, and they will ` +
    `get their own approval then.`
  );
}

/** System-prompt note appended for text-only edit runs. */
export const TEXT_ONLY_EDIT_PROMPT_NOTE =
  "TEXT-ONLY EDIT: the user asked for a text change only — no image work. " +
  "Do NOT call project.insert_asset, image.generate, image.stock, or image.upscale in this run — they are disabled. " +
  "Make the text change the user asked for, verify it, and report exactly that change.";
