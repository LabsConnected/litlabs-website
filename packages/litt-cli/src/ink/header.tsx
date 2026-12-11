/**
 * Header — the compact LiTT identity bar.
 *
 * ```
 *   ▄   ▪ ▄▄▄▄▄ ▄▄▄▄▄                              litt-coder:8k · Ollama · local
 *   █   █   █     █
 *   █▄▄▄▄ █   █     █
 *   ╰───────────────────╼ ◆
 *      T H I N K . B U I L D .
 *   litlabs-website / fix/studio-mission-20261030
 *   ──────────────────────────────────────────────────────────────
 * ```
 *
 * One row of identity, one row of workspace context, one divider —
 * everything shares the shell's content column. Diagnostic badges
 * (LOCAL/TOOLS/SIGNED OUT) were removed: the right side states the
 * provider lane and execution target, the account state lives in
 * /whoami and /status, and real tool work shows in the transcript
 * instead of as a permanent capability badge.
 *
 * Truthfulness: the right-hand lane label reflects the CONFIGURED
 * executionTarget and the probed lane — "Ollama · local" only when a
 * local daemon actually answered, otherwise the honest failure/pending
 * state. It never claims a provider this session cannot call.
 */

import React from "react";
import { Box, Text, useStdout } from "ink";
import type { ExecutionTarget } from "../lib/execution-target.js";
import { SectionDivider, classifyWidth, formatGitDirty, truncateMid } from "./ui-primitives.js";
import { FUSION_ART, FUSION_COMPACT, FusionLockup, type FusionActivity } from "./fusion-brand.js";
import { CONTENT_MEASURE, shortModelName } from "./text-wrap.js";
import type { ModelDefaultSource } from "../lib/model-default.js";

export function formatHeaderModel(
  brain: string,
  activeModel: string | null,
  defaultSource: ModelDefaultSource,
): string {
  return `${activeModel ?? brain} [${defaultSource}]`;
}

/**
 * Pure derivation of the header's right-hand "{model} · {lane} · {target}"
 * label. Extracted so it can be unit-tested directly — see header-badge.test.ts's
 * own rationale for testing Header's branches without a full Ink render harness.
 */
export function formatHeaderLaneText(
  brain: string,
  activeModel: string | null,
  providerLane: string,
  laneReady: boolean,
  laneError: string | null | undefined,
  executionTarget: ExecutionTarget,
  narrow: boolean,
  locus?: "LOCAL" | "PC-ASSISTED" | "REMOTE",
): string {
  // The lane label must agree with the status strip's execution locus.
  // The header used to print a config-derived "local" even when the
  // probe had answered over Tailscale (status strip: PC-ASSISTED) — the
  // same screen said two different things about where inference ran.
  const target = executionTarget === "remote"
    ? "REMOTE"
    : (locus ?? "LOCAL");
  const laneCore = laneReady
    ? `${providerLane} · ${target}`
    : laneError
      ? `${providerLane} ✗ · ${target}`
      : `${providerLane}… · ${target}`;
  // The brain label is the configured identity (what WILL serve); the
  // active model is what last actually served — prefer it when known.
  //
  // shortModelName() must run on the BARE model id, before the "[source]"
  // suffix is appended: shortModelName treats any input already containing
  // a space as a pre-formatted display label and passes it through
  // unchanged, so running it on formatHeaderModel()'s full
  // "model [source]" string (which always has that space) silently
  // skipped the title-casing it exists to do.
  const rawModel = activeModel ?? brain;
  const model = narrow ? null : shortModelName(rawModel);
  return model ? `${model} · ${laneCore}` : laneCore;
}

/**
 * Rows the Header occupies at a terminal width: the Fusion lockup plus
 * the project/branch context row and divider. The shell's fixed-height
 * content budget must use this exact count — under-counting pushes the
 * top of the lockup and the lane indicators off screen.
 */
export function headerRowsForColumns(columns: number): number {
  const lockupRows = classifyWidth(columns) === "narrow" ? FUSION_COMPACT.length : FUSION_ART.length;
  return lockupRows + 2;
}

export interface HeaderProps {
  project: string;
  projectRoot: string;
  branch: string;
  /** Brain label — the configured model/policy identity. */
  brain: string;
  /** Active model — what the runtime actually used (null until first run) */
  activeModel: string | null;
  /** Where the configured default came from. */
  defaultSource: ModelDefaultSource;
  /** Provider lane label for the right side (e.g. "Ollama", "OpenRouter"). */
  providerLane: string;
  /** Whether the provider lane is confirmed reachable. */
  laneReady: boolean;
  /** Lane failure reason — shown when the lane is not ready. */
  laneError?: string | null;
  connected: boolean;
  /** The CONFIGURED execution target (see lib/execution-target.ts). */
  executionTarget: ExecutionTarget;
  /** Where the MODEL executes — must match the status strip. */
  locus?: "LOCAL" | "PC-ASSISTED" | "REMOTE";
  localRuntime: string;
  remoteRuntime: string;
  mode: string;
  /** Git dirty-file count (modified + untracked). */
  gitModified?: number;
  gitUntracked?: number;
  /** Auth email — retained for call-site compat; not rendered. */
  authEmail?: string | null;
  /** Retained for call-site compat; account state lives in /status. */
  signedIn?: boolean;
  /** Compact flag retained for call-site compat. */
  compact?: boolean;
  /** Agent activity state — drives the ◆ signature diamond in the
   *  Fusion wordmark. Defaults to idle. */
  activity?: FusionActivity;
}

export function Header({
  project,
  branch,
  gitModified = 0,
  gitUntracked = 0,
  activity = "idle",
}: HeaderProps): React.ReactElement {
  const { stdout } = useStdout();
  const width = stdout?.columns ?? 80;
  const w = classifyWidth(width);
  // Shared content column — the SAME derivation LiTTShell uses, so the
  // header, divider, transcript, composer and footer share left/right
  // edges at every width. The old `width - 4` with a 32-column floor was
  // wider than the shell's column on narrow terminals, and on a very
  // narrow one it exceeded the terminal itself: the wordmark row wrapped,
  // grew past `headerRowsForColumns`, and collided with the transcript.
  const gutter = w === "narrow" ? 2 : 4;
  const contentWidth = Math.max(20, Math.min(CONTENT_MEASURE, width - gutter));

  // The right-hand model/provider/locus label is GONE from the header.
  // Model, provider, execution location and workspace now live in exactly
  // one place — the status strip under the composer — so the two can never
  // disagree and the wordmark can never be squeezed by a long label.
  // formatHeaderLaneText stays exported for its unit contract.

  const dirtyLabel = formatGitDirty(gitModified, gitUntracked);
  const projectLine = branch && branch !== "unknown"
    ? `${project} / ${branch}`
    : project;

  return (
    <Box flexDirection="column" paddingX={w === "narrow" ? 1 : 2}>
      <Box flexDirection="column" width={contentWidth}>
        {/* The lockup owns its rows alone. Nothing shares the row with
            the 27-column wordmark, so it can never be pushed or wrapped
            by a status label (the "logo/header collision"). */}
        <Box flexDirection="column">
          <FusionLockup
            variant={w === "narrow" ? "compact" : "full"}
            activity={activity}
          />
        </Box>
        {w !== "narrow" && projectLine.length > 0 && (
          <Text dimColor>{truncateMid(projectLine, contentWidth - (dirtyLabel ? dirtyLabel.length + 3 : 0))}{dirtyLabel ? ` · ${dirtyLabel}` : ""}</Text>
        )}
        {w === "narrow" && project.length > 0 && (
          <Text dimColor>{truncateMid(project, contentWidth)}</Text>
        )}
        <SectionDivider width={contentWidth} />
      </Box>
    </Box>
  );
}
