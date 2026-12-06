/**
 * Welcome — the idle LiTT shell face.
 *
 * The brand lives here: the repaired pixel-art LiTT Tree, rendered at the
 * largest size the terminal can actually hold.
 *
 *   wide + tall     hero tree (27×14) beside the wordmark and the prompt
 *   standard        compact tree (15×7) above the wordmark
 *   narrow (phone)  nano tree (7×2) inline with the wordmark, no panel
 *
 * The face is STATIC. The previous version revealed half of it after a
 * 300 ms timer, which repainted the whole region on every mount and made
 * long-press selection on Android jump; there is nothing to animate in a
 * still frame.
 *
 * The panel is a solid near-black surface with a deep-purple edge. The
 * background comes from `surfaceBackground()`, so `LITT_BG=transparent`
 * leaves a themed terminal's own backdrop in place.
 */

import React from "react";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "../colors.js";
import { classifyWidth, formatGitDirty, truncateMid } from "../ui-primitives.js";
import { TREE_COMPACT, TREE_HERO, TreeArt, TreeLockup } from "../litt-tree.js";
import { prefersCompactArt, surfaceBackground, supportsUnicodeArt } from "../terminal-capability.js";
import { useTerminalSize } from "../use-terminal-size.js";

/** The idle navigation strip. Same five destinations as before — only the
 *  presentation is unified (first item carries the lime accent). */
const NAV = ["MENU", "STATUS", "SYNC", "SERVICES", "HELP"] as const;

export interface WelcomeProps {
  /** Project name — shown as provenance under the wordmark. */
  project?: string;
  branch?: string;
  gitModified?: number;
  gitUntracked?: number;
  executionTarget?: "local" | "remote";
}

export function Welcome(props: WelcomeProps = {}): React.ReactElement {
  const { stdout } = useStdout();
  // The REAL viewport. Calling useTerminalSize() with no stream silently
  // fell back to 80x24 and shipped the phone layout to a 120-column
  // desktop — the compact tree and a narrow panel below a full-width
  // header, which is exactly what the first capture showed.
  const { columns, rows } = useTerminalSize(stdout);
  const w = classifyWidth(columns);
  // Same content column as the header/shell so every panel edge lines up.
  const panelWidth = Math.max(20, Math.min(72, columns - 4));
  const bg = surfaceBackground(COLORS);
  const ascii = !supportsUnicodeArt();
  const project = props.project ?? "workspace";
  const branch = props.branch ?? "unknown";
  const dirtyLabel = formatGitDirty(props.gitModified ?? 0, props.gitUntracked ?? 0);
  const workspaceLine = `${project} / ${branch}`;
  const metaLine = `${dirtyLabel || "Git clean"} · ${props.executionTarget ?? "local"}`;

  // EXACT height budget. The shell reserves `rows - 4 (header) - 5 (chrome)`
  // for this face; a panel one row taller than that does not "just fit" —
  // Ink drops the overflow lines, which is how the prompt and part of the
  // canopy disappeared in the first capture. These numbers are the real
  // rendered heights: art rows + border(2) + padding(2).
  const contentRows = rows - 9;
  const heroHeight = TREE_HERO.length + 4;            // 18
  const compactHeight = TREE_COMPACT.length + 1 + 2 + 1 + 4; // 15 without nav
  const useHero = w === "wide" && !prefersCompactArt(columns) && contentRows >= heroHeight;
  const useCompact = !useHero && w !== "narrow" && contentRows >= compactHeight;
  const fits = useHero || useCompact;

  const nav = (
    <Box marginTop={1} gap={2} flexWrap={w === "narrow" ? "wrap" : "nowrap"}>
      {NAV.map((word, index) => (
        <Text
          key={word}
          color={index === 0 ? COLORS.lime : COLORS.secondary}
          bold={index === 0}
        >
          {word}
        </Text>
      ))}
    </Box>
  );

  const prompt = (
    <>
      <Text color={COLORS.textBright} bold>What do you want to build?</Text>
      <Text color={COLORS.secondaryDim}>Type / for commands · @ for context</Text>
    </>
  );

  // ── Phone / tiny window: no panel, no border, minimum rows ──
  if (w === "narrow" || !fits) {
    return (
      <Box flexDirection="column" backgroundColor={bg} paddingX={1} width={Math.min(columns, panelWidth)}>
        <TreeLockup variant="nano" showTagline={false} ascii={ascii} />
        <Box flexDirection="column" marginTop={1}>
          {prompt}
          {w !== "narrow" && <Text color={COLORS.secondary}>{workspaceLine} · {metaLine}</Text>}
        </Box>
      </Box>
    );
  }

  // ── Desktop hero: tree beside the wordmark ──
  if (useHero) {
    return (
      <Box
        flexDirection="row"
        width={panelWidth}
        borderStyle="round"
        borderColor={COLORS.deep}
        backgroundColor={bg}
        paddingX={2}
        paddingY={1}
      >
        <TreeArt variant="hero" ascii={ascii} />
        <Box flexDirection="column" marginLeft={3} justifyContent="center" flexGrow={1}>
          <Text bold color={COLORS.brandBright}>LiTT</Text>
          <Text color={COLORS.lime}>AI DEVELOPMENT OS</Text>
          <Box flexDirection="column" marginTop={2}>
            {prompt}
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text color={COLORS.secondary}>{workspaceLine}</Text>
            <Text color={COLORS.secondaryDim}>{metaLine}</Text>
          </Box>
          {nav}
        </Box>
      </Box>
    );
  }

  // ── Standard: compact tree above the wordmark ──
  return (
    <Box
      flexDirection="column"
      width={panelWidth}
      borderStyle="round"
      borderColor={COLORS.deep}
      backgroundColor={bg}
      paddingX={2}
      paddingY={1}
    >
      {/* Same lockup as the hero, one size down: the wordmark sits BESIDE
          the art so the two never fight for the same rows. */}
      <Box flexDirection="row">
        <TreeArt variant="compact" ascii={ascii} />
        <Box flexDirection="column" marginLeft={2} justifyContent="center">
          <Text bold color={COLORS.brandBright}>LiTT</Text>
          <Text color={COLORS.lime}>AI DEVELOPMENT OS</Text>
        </Box>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {prompt}
        {/* Width budget is the panel minus border(2) and padding(4) —
            one column over and Ink wraps, which is what pushed the panel
            past the reserved region and dropped the prompt line. */}
        <Text color={COLORS.secondaryDim}>{truncateMid(`${workspaceLine} · ${metaLine}`, panelWidth - 6)}</Text>
      </Box>
      {/* The nav strip only when the extra row is genuinely available. */}
      {contentRows >= compactHeight + 1 ? nav : null}
    </Box>
  );
}
