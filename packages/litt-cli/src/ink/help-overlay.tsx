/**
 * HelpOverlay — the `?` help screen (spec §16).
 *
 * Lists all keyboard controls and slash commands. Closes on Esc/Enter/?.
 * Deferred features (Tab agents, Ctrl+O context) are marked "(soon)"
 * because the runtime does not yet provide an agent registry or context
 * selector — no fabricated capabilities (spec §5/§21).
 */

import React, { useCallback } from "react";
import { Box, Text } from "ink";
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

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.secondaryDim} paddingX={2} paddingY={1}>
      <Text bold color={COLORS.text}>LiTT — Help</Text>

      <Box marginTop={1} flexDirection="column">
        <Text dimColor>Controls</Text>
        {CONTROLS.map(([key, desc]) => (
          <Box key={key}>
            <Text color={COLORS.info}>{key.padEnd(10)}</Text>
            <Text dimColor>{`  ${desc}`}</Text>
          </Box>
        ))}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text dimColor>Slash Commands</Text>
        {/* Two columns — the full implemented set must stay visible on
            a standard 24-row terminal without scrolling. */}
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
      </Box>

      <Box marginTop={1}>
        <Text dimColor>Esc / Enter / ? to close</Text>
      </Box>
    </Box>
  );
}
