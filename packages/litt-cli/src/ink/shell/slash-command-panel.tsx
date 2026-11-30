import React from "react";
import { Box, Text } from "ink";
import { COLORS } from "../colors.js";

export interface SlashCommandEntry {
  command: string;
  display: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  { command: "/model", display: "/model [adaptive]", description: "Choose the model view" },
  { command: "/usage", display: "/usage", description: "Show session usage" },
  { command: "/clear", display: "/clear", description: "Clear the transcript" },
  { command: "/resume", display: "/resume [session-id]", description: "Resume a saved session" },
  { command: "/bypass", display: "/bypass", description: "Open bypass controls" },
  { command: "/mode", display: "/mode [mode]", description: "Choose an execution mode" },
  { command: "/accept-edits", display: "/accept-edits", description: "Open edit acceptance controls" },
  { command: "/autonomous", display: "/autonomous", description: "Open autonomous controls" },
  { command: "/billing", display: "/billing [on|off]", description: "Open billing controls" },
  { command: "/btw", display: "/btw [prompt]", description: "Ask a side question" },
  { command: "/bug", display: "/bug [description]", description: "Report a bug" },
  { command: "/cloud", display: "/cloud", description: "Open cloud controls" },
  { command: "/config", display: "/config", description: "Open configuration" },
  { command: "/context", display: "/context", description: "Show active context" },
  { command: "/continue", display: "/continue [session-id]", description: "Continue a saved session" },
  { command: "/copy", display: "/copy", description: "Copy the latest response" },
] as const;

function fuzzySubsequence(haystack: string, needle: string): boolean {
  let index = 0;
  for (const char of haystack) {
    if (char === needle[index]) index++;
    if (index === needle.length) return true;
  }
  return needle.length === 0;
}

export function filterSlashCommands(value: string): SlashCommandEntry[] {
  if (!value.startsWith("/") || /\s/.test(value)) return [];
  const query = value.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((entry) => {
    const command = entry.command.slice(1).toLowerCase();
    return command.includes(query) || fuzzySubsequence(command, query);
  });
}

export function SlashCommandPanel({
  commands,
  selectedIndex,
}: {
  commands: readonly SlashCommandEntry[];
  selectedIndex: number;
}): React.ReactElement | null {
  if (commands.length === 0) return null;
  const visibleRows = 8;
  const start = Math.max(0, Math.min(selectedIndex - visibleRows + 1, commands.length - visibleRows));
  const visible = commands.slice(start, start + visibleRows);

  return (
    <Box
      flexDirection="column"
      borderStyle="single"
      borderColor={COLORS.deep}
      backgroundColor="#000000"
      paddingX={1}
      marginBottom={1}
    >
      <Box justifyContent="space-between">
        <Text color={COLORS.brandBright} bold>COMMANDS</Text>
        <Text color={COLORS.secondary}>{commands.length} matches · Tab select · Enter accept</Text>
      </Box>
      {start > 0 && <Text color={COLORS.secondaryDim}>↑ more</Text>}
      {visible.map((entry, offset) => {
        const index = start + offset;
        const selected = index === selectedIndex;
        return (
          <Box key={entry.command}>
            <Text color={selected ? COLORS.brandBright : COLORS.secondaryDim}>{selected ? "› " : "  "}</Text>
            <Text color={selected ? COLORS.textBright : COLORS.text} bold={selected}>{entry.display.padEnd(26)}</Text>
            <Text color={COLORS.secondary}>{entry.description}</Text>
          </Box>
        );
      })}
      {start + visible.length < commands.length && <Text color={COLORS.secondaryDim}>↓ more</Text>}
    </Box>
  );
}
