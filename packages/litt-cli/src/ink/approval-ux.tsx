/**
 * ApprovalUX — human decision interface for gateway approval requests.
 *
 * Rendered PINNED directly above the composer (never buried in the
 * transcript scroll), so a pending approval is always actionable no
 * matter where the user has scrolled.
 *
 * While this is pending the shell is BLOCKED, not working — the footer
 * shows "⚠ Waiting for your approval", never "◉ Working".
 *
 * CRITICAL INVARIANT:
 *   The UI only returns a boolean (+ scope). It must NEVER manufacture
 *   a VerifiedApproval. The gateway remains responsible for:
 *     human decision → verifyApproval() → VerifiedApproval → capsule.approval
 *
 * Keys (approval owns ALL keyboard input while pending):
 *   [a]   — Approve once
 *   [⇧A]  — Approve similar (command class, this session; never dangerous)
 *   [d]   — Deny
 *   [Esc] — Deny AND cancel/stop the active mission (fail closed)
 *
 * Enter is deliberately unbound — accidental approval must be impossible.
 */

import React, { useCallback, useEffect, useState } from "react";
import { Box, Text } from "ink";
import { useOverlayKeyboard } from "./overlay-manager.js";
import { isEscape } from "./keyboard-utils.js";
import { COLORS } from "./colors.js";
import { clockIntervalMs } from "./motion.js";
import { riskBadge, formatDuration } from "./runtime-state.js";
import type { ApprovalPrompt } from "./cockpit-store.js";
import type { HunkEntry } from "../lib/text-diff.js";

export type ApprovalDecisionScope = "once" | "session";

export interface ApprovalUXProps {
  prompt: ApprovalPrompt;
  onDecision: (approved: boolean, scope: ApprovalDecisionScope) => void;
  /** Esc — deny the approval AND cancel the active mission. */
  onCancelMission?: () => void;
  /** Whether the preview is currently expanded — this is the SAME
   *  `toolDetails` flag the rest of the shell's Ctrl+O toggles. */
  expanded?: boolean;
  /** Ctrl+O while THIS component owns the keyboard — see onDecision's
   *  sibling keys below. The shell's global Ctrl+O handler never runs
   *  while an approval is pending (overlay-manager dispatches
   *  exclusively to the top keyboard owner), so expanding the preview
   *  must be handled here, not assumed to fall through. */
  onToggleDetails?: () => void;
}

/** How many hunk entries a collapsed (default) preview shows before cutting off. */
const COLLAPSED_PREVIEW_LINES = 6;

function previewLineColor(type: HunkEntry["type"]): string {
  switch (type) {
    case "add": return COLORS.success;
    case "del": return COLORS.error;
    case "skip": return COLORS.secondaryDim;
    case "omitted": return COLORS.warning;
    default: return COLORS.secondary;
  }
}

function previewLinePrefix(type: HunkEntry["type"]): string {
  switch (type) {
    case "add": return "+ ";
    case "del": return "- ";
    case "omitted": return "⚠ ";
    default: return "  ";
  }
}

function previewLineText(h: HunkEntry): string {
  if (h.type === "skip") return `... ${h.count} unchanged line${h.count === 1 ? "" : "s"} ...`;
  // "omitted" is NOT a claim that this content is unchanged — it is
  // real, possibly-changed content this preview could not show. Kept
  // visually distinct (warning color, its own prefix) from "skip" so
  // the two can never be mistaken for each other.
  if (h.type === "omitted") return `${h.count} more changed line${h.count === 1 ? "" : "s"} NOT SHOWN`;
  return h.text;
}

/**
 * The content/diff preview for a project.write_file approval. Collapsed
 * by default — shows only the first few hunk entries — and expands via
 * Ctrl+O, handled directly by THIS component (see the keyboard handler
 * below) since approval owns the keyboard exclusively while pending and
 * the shell's global Ctrl+O handler never runs during that time.
 */
function ApprovalPreviewBox({ prompt, expanded }: { prompt: ApprovalPrompt; expanded: boolean }): React.ReactElement | null {
  const preview = prompt.preview;
  if (!preview) return null;

  if (preview.unavailableReason) {
    return (
      <Box flexDirection="column">
        <Box>
          <Text color={COLORS.gold} bold>[MODIFY]</Text>
          <Text color={COLORS.secondaryBright}> {preview.path}</Text>
        </Box>
        <Text color={COLORS.warning} bold>⚠ Content preview not available — {preview.unavailableReason}.</Text>
        <Text color={COLORS.warning}>  Approving still writes the FULL proposed content; this card cannot show it.</Text>
      </Box>
    );
  }

  const visible = expanded ? preview.hunks : preview.hunks.slice(0, COLLAPSED_PREVIEW_LINES);
  const hiddenCount = preview.hunks.length - visible.length;

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={COLORS.gold} bold>[{preview.kind === "create" ? "NEW FILE" : "MODIFY"}]</Text>
        <Text color={COLORS.secondaryBright}> {preview.path}</Text>
      </Box>
      {preview.truncated && (
        <Text color={COLORS.warning} bold>⚠ Part of the proposed change is not shown below (too large to preview in full).</Text>
      )}
      {visible.map((h, i) => (
        <Text key={i} color={previewLineColor(h.type)}>
          {previewLinePrefix(h.type)}{previewLineText(h)}
        </Text>
      ))}
      {hiddenCount > 0 && (
        <Text color={COLORS.secondaryDim}>  +{hiddenCount} more line{hiddenCount === 1 ? "" : "s"} — Ctrl+O to expand</Text>
      )}
    </Box>
  );
}

/** Badge color — loud only for genuinely dangerous states. */
function badgeColor(label: string): string {
  switch (label) {
    case "READ": return COLORS.success;
    case "WRITE": return COLORS.gold;
    case "DEPLOY": return COLORS.warning;
    default: return COLORS.error;
  }
}

export function ApprovalUX({ prompt, onDecision, onCancelMission, expanded = false, onToggleDetails }: ApprovalUXProps): React.ReactElement {
  // Approval wait timer — paused, per-second, ONLY while pending.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), clockIntervalMs(1000));
    return () => clearInterval(timer);
  }, []);
  const waitSeconds = Math.max(0, Math.floor((Date.now() - prompt.since) / 1000));

  // Register as keyboard owner — takes ALL keyboard events when active.
  // Priority over the composer: the composer is disabled while blocked,
  // and printable keys route ONLY to the top overlay owner.
  useOverlayKeyboard("approval", useCallback((input, key) => {
    if (input === "a") {
      onDecision(true, "once");
    } else if (input === "A") {
      onDecision(true, "session");
    } else if (input === "d" || input === "D") {
      onDecision(false, "once");
    } else if (isEscape(key, input)) {
      // Esc = deny + stop the mission. Fail closed, always.
      onCancelMission?.();
    } else if (key.ctrl && (input === "\x03" || input === "c" || input === "C")) {
      // Ctrl+C while an approval owns the keyboard — same full cancel.
      onCancelMission?.();
    } else if (key.ctrl && (input === "o" || input === "O")) {
      // Ctrl+O — expand/collapse the preview. Handled here, not just at
      // the app level: overlay-manager dispatches EXCLUSIVELY to the top
      // keyboard owner while one is registered, so the shell's global
      // Ctrl+O handler (app.tsx) never sees this keypress while approval
      // is pending. Without this, a long diff's "Ctrl+O to expand" hint
      // would be a dead end — exactly the hidden-content risk this
      // preview exists to prevent.
      onToggleDetails?.();
    }
  }, [onDecision, onCancelMission, onToggleDetails]));

  const badge = riskBadge(prompt.risk, null, prompt.readOnly);
  const badgeCol = badgeColor(badge);
  const queued = prompt.depth > 1 ? prompt.depth - 1 : 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={COLORS.gold}
      paddingX={1}
      paddingY={0}
    >
      <Box justifyContent="space-between">
        <Text color={COLORS.gold} bold>⚠ APPROVAL</Text>
        <Text color={COLORS.gold}>{formatDuration(waitSeconds)}</Text>
      </Box>
      <Box>
        <Text color={badgeCol} bold>[{badge}]</Text>
        <Text dimColor> </Text>
        <Text color={COLORS.textBright}>{prompt.action}</Text>
        {queued > 0 && (
          <Text color={COLORS.gold}>{` · ${queued} queued`}</Text>
        )}
      </Box>
      <ApprovalPreviewBox prompt={prompt} expanded={expanded} />
      <Box>
        <Text color={COLORS.success} bold>[a]</Text>
        <Text> once  </Text>
        <Text color={COLORS.success} bold>[⇧a]</Text>
        <Text> similar  </Text>
        <Text color={COLORS.error} bold>[d]</Text>
        <Text> deny  </Text>
        <Text color={COLORS.gold} bold>[esc]</Text>
        <Text> cancel</Text>
      </Box>
    </Box>
  );
}
