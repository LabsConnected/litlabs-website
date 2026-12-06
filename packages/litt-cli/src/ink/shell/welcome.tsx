/**
 * Welcome — the idle LiTT shell face.
 *
 * Minimal by design: the Header directly above already carries the
 * brand (Fusion wordmark + THINK. BUILD. tagline) and the project/branch line —
 * repeating either here was the defect this file exists to fix (two
 * different tree sizes, two copies of the same project/branch text,
 * a large bordered panel around what amounts to a single prompt line).
 * Welcome now shows only what the Header doesn't: a personalized
 * greeting when an identity is known, the "what do you want to build"
 * prompt, and a short strip of real commands — no border, no second
 * logo, no restated project info.
 *
 * NAV previously listed "SYNC" and "SERVICES", neither of which is a
 * real slash command (see command-palette.tsx's own list) — replaced
 * with commands that actually exist.
 */

import React from "react";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "../colors.js";
import { classifyWidth } from "../ui-primitives.js";
import { useTerminalSize } from "../use-terminal-size.js";

/** Five real slash commands (command-palette.tsx) — the first carries
 *  the lime accent as the suggested next step. */
const NAV = ["/menu", "/status", "/model", "/diff", "/help"] as const;

export interface WelcomeProps {
  /** Signed-in identity, when known — e.g. "larry.b@gmail.com". Used
   *  only to derive a personalized greeting; never displayed raw. */
  authEmail?: string | null;
}

/** "Larry B" from "larry.b@gmail.com" — the local-part, dot/underscore/
 *  hyphen-separated words title-cased. Falls back to null (no greeting)
 *  for anything that doesn't look like a plausible name fragment. */
function displayNameFromEmail(email: string): string | null {
  const local = email.split("@")[0]?.trim();
  if (!local) return null;
  const words = local.split(/[._-]+/).filter(Boolean);
  if (words.length === 0) return null;
  return words
    .map((w) => (/^[a-zA-Z]+$/.test(w) ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(" ");
}

function timeGreeting(hour: number): string {
  if (hour < 5) return "Working late";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

export function Welcome(props: WelcomeProps = {}): React.ReactElement {
  const { stdout } = useStdout();
  const { columns } = useTerminalSize(stdout);
  const narrow = classifyWidth(columns) === "narrow";
  const name = props.authEmail ? displayNameFromEmail(props.authEmail) : null;

  const nav = (
    <Box marginTop={1} gap={2} flexWrap={narrow ? "wrap" : "nowrap"}>
      {NAV.map((word, index) => (
        <Text key={word} color={index === 0 ? COLORS.lime : COLORS.secondary} bold={index === 0}>
          {word}
        </Text>
      ))}
    </Box>
  );

  return (
    <Box flexDirection="column" marginTop={narrow ? 0 : 1}>
      {name && <Text color={COLORS.secondaryBright}>{timeGreeting(new Date().getHours())}, {name}.</Text>}
      <Text color={COLORS.textBright} bold>What do you want to build?</Text>
      <Text color={COLORS.secondaryDim}>Type / for commands · @ for context</Text>
      {nav}
    </Box>
  );
}
