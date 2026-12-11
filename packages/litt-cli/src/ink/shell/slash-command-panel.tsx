import React from "react";
import { Box, Text } from "ink";
import { COLORS } from "../colors.js";

export interface SlashCommandEntry {
  command: string;
  display: string;
  description: string;
}

// Only commands the controller actually implements may appear here —
// an advertised command that falls through to the model lane is a lie.
// Keep this list in sync with the /help overlay and submit() handlers.
export const SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  { command: "/new", display: "/new", description: "New conversation" },
  { command: "/resume", display: "/resume [session-id]", description: "Resume a saved session" },
  { command: "/inspect", display: "/inspect [focus]", description: "Inspect the project" },
  { command: "/fix", display: "/fix [problem]", description: "Diagnose + fix" },
  { command: "/plan", display: "/plan", description: "Plan — read-only" },
  { command: "/act", display: "/act", description: "Act — execute, ask before changes" },
  { command: "/mode", display: "/mode [plan|act]", description: "Choose an execution mode" },
  { command: "/verify", display: "/verify", description: "Runtime truth gate" },
  { command: "/diff", display: "/diff", description: "Review changes" },
  { command: "/ship", display: "/ship", description: "Commit / push" },
  { command: "/pr", display: "/pr [title]", description: "Open a pull request" },
  { command: "/build", display: "/build", description: "Build the project" },
  { command: "/check", display: "/check", description: "Typecheck the project" },
  { command: "/test", display: "/test", description: "Run project tests" },
  { command: "/workspace", display: "/workspace", description: "Switch project" },
  { command: "/branch", display: "/branch [name]", description: "Switch/create branch" },
  { command: "/files", display: "/files", description: "Find project files" },
  { command: "/attach", display: "/attach <path>", description: "Attach an image or document" },
  { command: "/detach", display: "/detach <n|all>", description: "Remove attachments" },
  { command: "/model", display: "/model [adaptive]", description: "Choose the model view" },
  { command: "/models", display: "/models", description: "Select model (alias)" },
  { command: "/routing", display: "/routing", description: "Routing settings" },
  { command: "/refresh", display: "/refresh", description: "Re-probe Ollama + refresh models" },
  { command: "/status", display: "/status", description: "Runtime details" },
  { command: "/activity", display: "/activity", description: "Activity feed" },
  { command: "/doctor", display: "/doctor", description: "Diagnose LiTT" },
  { command: "/nexus", display: "/nexus", description: "Resources: KEEP / STOP / ON-DEMAND" },
  { command: "/settings", display: "/settings", description: "Shell settings" },
  { command: "/run", display: "/run <cmd> [args]", description: "Run arbitrary command" },
  { command: "/route", display: "/route", description: "Routing information" },
  { command: "/providers", display: "/providers", description: "Provider health" },
  { command: "/local", display: "/local", description: "Switch to LOCAL mode" },
  { command: "/devices", display: "/devices", description: "PC/phone health + provenance" },
  { command: "/pc", display: "/pc <cmd>", description: "Read-only command on the PC" },
  { command: "/phone", display: "/phone <cmd>", description: "Read-only command on the phone" },
  { command: "/remote", display: "/remote", description: "Switch to REMOTE mode" },
  { command: "/litt", display: "/litt", description: "Return to LiTT conversation" },
  { command: "/palette", display: "/palette", description: "Open the command palette" },
  { command: "/menu", display: "/menu", description: "Open the command menu" },
  { command: "/clear", display: "/clear", description: "Clear the transcript" },
  { command: "/exit", display: "/exit", description: "Exit LiTT" },
  { command: "/help", display: "/help", description: "Show commands" },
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
        <Text color={COLORS.secondary}>{commands.length} matches · ↑↓ select · Enter accept · Esc clear</Text>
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
