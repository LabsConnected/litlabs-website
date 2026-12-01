/**
 * Welcome — the idle LiTT shell face.
 *
 * One-shot entrance (~300ms): the shard fades in, then the prompt and
 * concrete suggestions. Then it is STATIC — never animates again. The
 * moment the user submits, this area becomes the transcript inside the
 * SAME reserved region — no reflow, no jumping.
 *
 * The black framed panel is the CLI-PC standard. The five-word menu is
 * intentionally discoverable without claiming that UX-only entries alter
 * command semantics.
 */

import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "../colors.js";
import { classifyWidth } from "../ui-primitives.js";
import { LiTTMark } from "../litt-mark.js";

const REVEAL_MS = 300;

export interface WelcomeProps {
  /** Project name — retained for call-site compatibility. */
  project?: string;
  branch?: string;
  gitModified?: number;
  gitUntracked?: number;
  executionTarget?: "local" | "remote";
}

export function Welcome(props: WelcomeProps = {}): React.ReactElement {
  const { stdout } = useStdout();
  const width = stdout?.columns ?? 80;
  const w = classifyWidth(width);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    if (revealed) return;
    const t = setTimeout(() => setRevealed(true), REVEAL_MS);
    return () => clearTimeout(t);
  }, [revealed]);

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={COLORS.secondaryDim}
      backgroundColor="#000000"
      paddingX={2}
      paddingY={1}
      marginTop={1}
    >
      <Box justifyContent="space-between">
        <LiTTMark state="idle" showWordmark />
        <Text color={COLORS.brand}>▞ ▚</Text>
      </Box>

      <Box marginTop={1} gap={2}>
        {(["MENU", "STATUS", "SYNC", "SERVICES", "HELP"] as const).map((word, index) => (
          <Text key={word} color={index === 0 ? COLORS.brandBright : COLORS.secondary}>{word}</Text>
        ))}
      </Box>

      {revealed && (
        <>
          {w !== "narrow" && (
            <Box flexDirection="column" marginTop={1}>
              <Text color={COLORS.secondary}>{props.project ?? "workspace"} / {props.branch ?? "unknown"}</Text>
              <Text color={COLORS.secondaryDim}>
                {(props.gitModified ?? 0) + (props.gitUntracked ?? 0)} changed · {props.executionTarget ?? "local"}
              </Text>
            </Box>
          )}
          <Box marginTop={2}>
            <Text color={COLORS.textBright} bold>What do you want to build?</Text>
          </Box>

          {w !== "narrow" && (
            <Box flexDirection="column" marginTop={1}>
              <Text color={COLORS.secondaryDim}>Type / for commands · @ for context</Text>
            </Box>
          )}
        </>
      )}
    </Box>
  );
}
