/**
 * Unfinished-draft marker (Duet defect #2, 2026-12-17).
 *
 * A failed or stopped build used to leave its half-written files in the
 * workspace with nothing distinguishing them from a finished site — the
 * preview then served the partial page (invented prices, sample reviews,
 * wrong hours) as if it were the real thing. Git checkpoints cannot roll
 * a static workspace back (Gate 1: no repository, no exec), so instead
 * the run settlement records the truth in the workspace itself:
 *
 * - A run that mutated files and then failed/was stopped writes
 *   `.litt/unfinished-draft.json`.
 * - A run that completes clears it.
 * - The workspace-state route reads it and the preview panel labels the
 *   frame "Unfinished draft — the last build did not finish" for as
 *   long as it is present.
 *
 * The marker is best-effort: writing or clearing it must never fail a
 * settlement, so every helper here swallows transport errors.
 */

export const UNFINISHED_DRAFT_MARKER_PATH = ".litt/unfinished-draft.json";

export interface UnfinishedDraftMarker {
  failedAt: string;
  reason: string;
}

interface DraftMarkerTransport {
  writeFile(path: string, content: string): Promise<unknown>;
  deleteFile(path: string): Promise<unknown>;
}

export function buildUnfinishedDraftMarker(
  reason: string,
  now: Date = new Date(),
): UnfinishedDraftMarker {
  return {
    failedAt: now.toISOString(),
    reason: (reason || "The last build did not finish.").slice(0, 300),
  };
}

export async function writeUnfinishedDraftMarker(
  transport: DraftMarkerTransport,
  reason: string,
): Promise<void> {
  try {
    await transport.writeFile(
      UNFINISHED_DRAFT_MARKER_PATH,
      JSON.stringify(buildUnfinishedDraftMarker(reason), null, 2),
    );
  } catch {
    // Best-effort — settlement truth must not depend on the marker write.
  }
}

export async function clearUnfinishedDraftMarker(
  transport: DraftMarkerTransport,
): Promise<void> {
  try {
    await transport.deleteFile(UNFINISHED_DRAFT_MARKER_PATH);
  } catch {
    // A missing marker is the expected case on most completions.
  }
}

/**
 * Keep the workspace's draft truth in step with a settled run.
 * `mutated` is the run's own evidence that files changed this run —
 * a failed run that changed nothing leaves no draft behind.
 */
export async function syncUnfinishedDraftMarker(
  transport: DraftMarkerTransport,
  input: { status: string; mutated: boolean; reason: string },
): Promise<void> {
  if (input.status === "completed") {
    await clearUnfinishedDraftMarker(transport);
    return;
  }
  if ((input.status === "failed" || input.status === "cancelled") && input.mutated) {
    await writeUnfinishedDraftMarker(transport, input.reason);
  }
}

/** Parse a marker file's contents; null when absent or malformed. */
export function parseUnfinishedDraftMarker(
  content: string | null | undefined,
): UnfinishedDraftMarker | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as Partial<UnfinishedDraftMarker>;
    if (typeof parsed.failedAt !== "string" || typeof parsed.reason !== "string") {
      return null;
    }
    return { failedAt: parsed.failedAt, reason: parsed.reason };
  } catch {
    return null;
  }
}
