/**
 * Pure formatter for a session-save failure. session-store.ts already
 * puts everything a person needs to recover — the exact target path,
 * the original error code/message, and whether the current turn was
 * saved — into the thrown error's message. This turns that into an
 * activity-feed entry: a short summary that fits the feed, with the
 * complete original message preserved as fullText so Ctrl+O/Ctrl+G
 * still reveals every detail.
 */
import type { ActivityEntry } from "./cockpit-store.js";

export function sessionPersistenceFailure(
  error: unknown,
): Pick<ActivityEntry, "type" | "tag" | "semantic" | "text" | "fullText"> {
  const message = error instanceof Error ? error.message : String(error);
  return {
    type: "error",
    tag: "SAVE",
    semantic: "failed",
    text: "Session save failed — current turn was not saved. Ctrl+O for details.",
    fullText: message,
  };
}
