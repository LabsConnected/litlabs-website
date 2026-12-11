/**
 * HelpOverlay — the `?` / `/help` help screen (spec §16).
 *
 * Lists the keyboard controls and every slash command. Closes on
 * Esc/Enter/?.
 *
 * Height tiers. The full reference (17 control rows + one row per command
 * pair) tallies ~45 rows, so on a 34-row terminal it painted past the
 * viewport and on a 24-row phone the command index was entirely off-screen.
 * The overlay now degrades by height instead of overflowing:
 *
 *   rows >= 46  full: controls + commands with descriptions
 *   rows 29..45 controls (two columns) + commands (three columns, names)
 *   rows < 29   commands only — a phone has no keyboard to drive the
 *               shortcut block, and the command index is the navigation
 *               surface a touch-only operator actually needs
 *
 * No command is ever dropped; only annotations give up space.
 *
 * Deferred features (Tab agents, Ctrl+O context) are marked "(soon)"
 * because the runtime does not yet provide an agent registry or context
 * selector — no fabricated capabilities (spec §5/§21).
 */

import React, { useCallback } from "react";
import { Box, Text, useStdout } from "ink";
import { COLORS } from "./colors.js";
import { useOverlayKeyboard } from "./overlay-manager.js";
import { isEnter, isEscape, type KeyInfo } from "./keyboard-utils.js";
import { SLASH_COMMANDS } from "./shell/slash-command-panel.js";

const CONTROLS: Array<[string, string]> = [
  ["Ctrl+K", "Command palette (/ opens inline commands)"],
  ["@", "Context picker"],
  ["Tab", "Plan / Act toggle"],
  ["F2", "Model center"],
  ["Ctrl+L", "Clear transcript"],
  ["Ctrl+N", "New session"],
  ["Ctrl+R", "Resume session"],
  ["Ctrl+O", "Toggle execution details"],
  ["Ctrl+G", "Expand/collapse latest activity detail"],
  ["Ctrl+D", "Diff view · exit when composer empty"],
  ["PgUp/PgDn", "Scroll transcript"],
  ["Home/End", "Jump to transcript start/end"],
  ["v", "View failure report (after a failed run)"],
  ["Esc", "Close overlay / stop working"],
  ["Ctrl+C", "Cancel run (exit when idle)"],
  ["↑ / ↓", "Input history (or picker navigation)"],
  ["?", "This help screen"],
];

// Slash commands render straight from SLASH_COMMANDS — the same list
// the inline composer panel filters — so help can never advertise a
// command the controller does not implement (or hide one it does).
const COMMANDS = SLASH_COMMANDS.map((e) => [e.command, e.description] as [string, string]);

export interface HelpOverlayProps {
  onCancel: () => void;
}

export function HelpOverlay({ onCancel }: HelpOverlayProps): React.ReactElement {
  useOverlayKeyboard("help", useCallback((input: string, key: KeyInfo) => {
    if (isEnter(key, input) || isEscape(key, input) || input === "?") onCancel();
  }, [onCancel]));

  const { stdout } = useStdout();
  const rows = stdout?.rows ?? 40;
  const full = rows >= 46;
  const showControls = rows >= 29;

  const commandsBlock = full ? (
    <Box flexDirection="row">
      {([0, 1] as const).map((col) => (
        <Box key={col} flexDirection="column" flexGrow={1} paddingRight={col === 0 ? 2 : 0}>
          {COMMANDS.filter((_, i) => i % 2 === col).map(([cmd, desc]) => (
            <Box key={cmd}>
              <Text color={COLORS.text} bold>{cmd.padEnd(12)}</Text>
              <Text dimColor>{`  ${desc}`}</Text>
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  ) : (
    <Box flexDirection="row" flexWrap="wrap">
      {COMMANDS.map(([cmd]) => (
        <Text key={cmd} color={COLORS.text}>{cmd.padEnd(12)}</Text>
      ))}
    </Box>
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={COLORS.secondaryDim}
      paddingX={2}
      paddingY={full ? 1 : 0}
    >
      <Text bold color={COLORS.text}>LiTT — Help</Text>

      {showControls && (
        <Box marginTop={1} flexDirection="column">
          <Text dimColor>Controls</Text>
          <Box flexDirection="row">
            {([0, 1] as const).map((col) => (
              <Box key={col} flexDirection="column" flexGrow={1} paddingRight={col === 0 ? 2 : 0}>
                {CONTROLS.filter((_, i) => i % 2 === col).map(([key, desc]) => (
                  <Box key={key}>
                    <Text color={COLORS.info}>{key.padEnd(10)}</Text>
                    <Text dimColor>{`  ${desc}`}</Text>
                  </Box>
                ))}
              </Box>
            ))}
          </Box>
        </Box>
      )}

      <Box marginTop={1} flexDirection="column">
        <Text dimColor>{full ? "Slash Commands" : "Commands"}</Text>
        {commandsBlock}
      </Box>

      <Box marginTop={full ? 1 : 0}>
        <Text dimColor>Esc / Enter / ? to close</Text>
      </Box>
    </Box>
  );
}
