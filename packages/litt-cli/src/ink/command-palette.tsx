/**
 * CommandPalette — the LiTT command palette (/ or Ctrl+K).
 *
 * Grouped by intent (NEW / BUILD / WORKSPACE / LiTT / SHELL), fuzzy
 * filtered as you type, arrow-key navigated, Enter to activate,
 * Esc to close. Every command in the palette is wired in the
 * controller — the palette never executes anything itself.
 *
 * Visual upgrades (2026-08-29):
 *   - Compact: max 8 visible rows (no overwhelming the shell)
 *   - Selected row: brand color + › arrow
 *   - Group headers: dim uppercase
 *   - Thin separator below header
 *   - Clean empty/no-match state
 *   - Keyboard hint footer
 *
 * Keyboard (owns all keys while open):
 *   ↑↓       navigate
 *   Enter    select
 *   type     fuzzy filter
 *   Space    close (args mode — see onSpace)
 *   Esc      close
 */

import React, { useState, useCallback } from "react";
import { Box, Text, useStdout } from "ink";
import { useOverlayKeyboard } from "./overlay-manager.js";
import { isEnter, isEscape, isUpArrow, isDownArrow, isBackspace, isPrintable } from "./keyboard-utils.js";
import { COLORS } from "./colors.js";
import { SectionDivider } from "./ui-primitives.js";

export interface PaletteAction {
  /** The command executed on select (e.g. "/verify"). */
  id: string;
  label: string;
  shortcut?: string;
  /** Display group. */
  group: string;
}

export interface CommandPaletteProps {
  actions: PaletteAction[];
  onSelect: (action: PaletteAction) => void;
  onCancel: () => void;
  /**
   * Called when the user types a space — the palette should close and
   * the composer should retain the full input for argument entry.
   * If not provided, spaces are treated as part of the query (legacy).
   */
  onSpace?: () => void;
  /** Seed the filter (e.g. "ver" when opened by typing /ver). */
  initialQuery?: string;
}

/** Fuzzy score: subsequence match, prefix bonus, adjacency bonus. */
export function fuzzyScore(query: string, target: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (t.startsWith(q)) return 100 + q.length * 2; // prefix — best
  let ti = 0;
  let score = 0;
  let consecutive = 0;
  for (let qi = 0; qi < q.length; qi++) {
    let found = -1;
    for (let j = ti; j < t.length; j++) {
      if (t[j] === q[qi]) { found = j; break; }
    }
    if (found === -1) return -1;
    score += 10;
    if (found === ti) { consecutive++; score += consecutive; } else { consecutive = 0; }
    ti = found + 1;
  }
  return score;
}

/**
 * Normalize a slash-prefixed query or command id for matching: strip the
 * leading "/" so "doctor", "/doctor", "doc" and "/doc" all compare the
 * same way. Displayed labels and ids are never altered — this is a
 * matching-only normalization.
 */
export function normalizeCommandQuery(value: string): string {
  return value.trim().replace(/^\/+/, "");
}

export function CommandPalette({ actions, onSelect, onCancel, onSpace, initialQuery = "" }: CommandPaletteProps): React.ReactElement {
  const { stdout } = useStdout();
  const width = stdout?.columns ?? 80;
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [query, setQuery] = useState(initialQuery);

  const filtered = useCallback(() => {
    // Normalize the leading "/" away on BOTH the query and the command id
    // so "doctor", "/doctor", "doc" and "/doc" all find /doctor.
    // Labels keep participating in matching as before.
    const q = normalizeCommandQuery(query);
    if (!q) return actions;
    return actions
      .map((a) => ({
        a,
        score: Math.max(
          fuzzyScore(q, a.label),
          fuzzyScore(q, normalizeCommandQuery(a.id)),
        ),
      }))
      .filter((x) => x.score >= 0)
      .sort((x, y) => y.score - x.score)
      .map((x) => x.a);
  }, [actions, query])();

  useOverlayKeyboard("command-palette", useCallback((input, key) => {
    if (isUpArrow(key)) {
      setSelectedIdx((prev) => Math.max(0, prev - 1));
    } else if (isDownArrow(key)) {
      setSelectedIdx((prev) => Math.min(filtered.length - 1, prev + 1));
    } else if (isEnter(key, input)) {
      const idx = filtered.length === 0 ? -1 : Math.min(selectedIdx, filtered.length - 1);
      if (idx >= 0 && filtered[idx]) onSelect(filtered[idx]);
    } else if (isEscape(key, input)) {
      onCancel();
    } else if (isBackspace(key, input)) {
      if (query.length === 0) {
        onCancel();
      } else {
        setQuery((prev) => prev.slice(0, -1));
        setSelectedIdx(0);
      }
    } else if (isPrintable(input, key)) {
      // A space after the command token means the user is starting to
      // type arguments. Close the palette and let the composer handle
      // the rest — the palette should never search arguments.
      if (input === " " && onSpace) {
        onSpace();
        return;
      }
      setQuery((prev) => prev + input);
      setSelectedIdx(0);
    }
  }, [filtered, selectedIdx, onSelect, onCancel, query.length, onSpace]));

  // Render grouped; selectedIdx is a flat index across all groups.
  // Scroll window: the highlight is kept visible — rows above/below the
  // window are not rendered (previously the first MAX_ROWS were pinned
  // and the cursor could move off-screen with no way back).
  const MAX_ROWS = 8;
  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const maxStart = Math.max(0, filtered.length - MAX_ROWS);
  const windowStart = Math.min(Math.max(0, clampedIdx - Math.floor(MAX_ROWS / 2)), maxStart);
  const windowEnd = windowStart + MAX_ROWS;
  const groups = [...new Set(filtered.map((a) => a.group))];
  // Flat index where each group's first row sits, so group headers only
  // render when at least one of their rows is inside the window.
  const groupStart = new Map<string, number>();
  {
    let acc = 0;
    for (const g of groups) {
      groupStart.set(g, acc);
      acc += filtered.reduce((n, a) => n + (a.group === g ? 1 : 0), 0);
    }
  }
  const dividerWidth = Math.max(20, Math.min(width - 8, 48));

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.secondaryDim} paddingX={2} paddingY={1}>
      {/* Header — compact, one line */}
      <Box marginBottom={0}>
        <Text bold color={COLORS.text}>COMMANDS</Text>
        {query && (
          <>
            <Text dimColor> — </Text>
            <Text color={COLORS.brand}>{query}</Text>
          </>
        )}
      </Box>
      <Box marginTop={0} marginBottom={1}>
        <SectionDivider width={dividerWidth} />
      </Box>

      {/* Command list — grouped, scroll window keeps selection visible */}
      {groups.map((group) => {
        const items = filtered.filter((a) => a.group === group);
        if (items.length === 0) return null;
        const gStart = groupStart.get(group) ?? 0;
        const gEnd = gStart + items.length;
        if (gEnd <= windowStart || gStart >= windowEnd) return null;
        let flatIdx = gStart;
        return (
          <Box key={group} flexDirection="column" marginBottom={0}>
            <Text dimColor>{group}</Text>
            {items.map((action) => {
              const idx = flatIdx++;
              if (idx < windowStart || idx >= windowEnd) return null;
              const isSelected = idx === clampedIdx;
              return (
                <Box key={action.id}>
                  <Text color={isSelected ? COLORS.brand : COLORS.secondaryDim}>
                    {isSelected ? "›" : " "}
                  </Text>
                  <Text color={isSelected ? COLORS.brand : COLORS.text} bold={isSelected}>
                    {" "}{action.id}
                  </Text>
                  <Text dimColor>  {action.label}</Text>
                  {action.shortcut && <Text dimColor>  ({action.shortcut})</Text>}
                </Box>
              );
            })}
          </Box>
        );
      })}

      {/* Empty state — clean, not alarming */}
      {filtered.length === 0 && (
        <Text dimColor>No matches — type a command name or Esc to close</Text>
      )}

      {/* Scroll position indicators */}
      {windowStart > 0 && <Text dimColor>  ↑ {windowStart} more above</Text>}
      {windowEnd < filtered.length && <Text dimColor>  ↓ {filtered.length - windowEnd} more below</Text>}

      {/* Footer — keyboard hints, dim */}
      <Box marginTop={1}>
        <Text dimColor>↑↓ navigate · Enter select · Esc close</Text>
      </Box>
    </Box>
  );
}

/** The full command set — every id is handled by the controller. */
export const DEFAULT_ACTIONS: PaletteAction[] = [
  { id: "/new", label: "New conversation", group: "NEW" },
  { id: "/resume", label: "Resume previous session", group: "NEW" },
  { id: "/local", label: "Switch to LOCAL mode", group: "MODE" },
  { id: "/remote", label: "Switch to REMOTE mode", group: "MODE" },
  { id: "/mode", label: "Execution mode — plan or act", group: "MODE" },
  { id: "/inspect", label: "Inspect project", group: "BUILD" },
  { id: "/plan", label: "Plan only — read, reason, propose", group: "BUILD", shortcut: "Tab" },
  { id: "/act", label: "Act — execute, ask before changes", group: "BUILD", shortcut: "Tab" },
  { id: "/fix", label: "Diagnose + fix current problem", group: "BUILD" },
  { id: "/verify", label: "Tests · typecheck · build", group: "BUILD" },
  { id: "/build", label: "Build the project", group: "BUILD" },
  { id: "/check", label: "Typecheck the project", group: "BUILD" },
  { id: "/test", label: "Run project tests", group: "BUILD" },
  { id: "/diff", label: "Review LiTT changes", group: "BUILD", shortcut: "Ctrl+D" },
  { id: "/ship", label: "Commit / push / deploy", group: "BUILD" },
  { id: "/pr", label: "Open a pull request", group: "BUILD" },
  { id: "/workspace", label: "Switch project/worktree", group: "WORKSPACE", shortcut: "Ctrl+O" },
  { id: "/branch", label: "Switch/create branch", group: "WORKSPACE" },
  { id: "/files", label: "Find project files", group: "WORKSPACE" },
  { id: "/model", label: "Select model", group: "LiTT" },
  { id: "/models", label: "Select model (alias)", group: "LiTT" },
  { id: "/routing", label: "Routing settings", group: "LiTT" },
  { id: "/refresh", label: "Re-probe Ollama + refresh models", group: "LiTT" },
  { id: "/status", label: "Runtime details", group: "LiTT" },
  { id: "/activity", label: "Activity feed - live mission events", group: "LiTT" },
  { id: "/doctor", label: "Diagnose LiTT", group: "LiTT" },
  { id: "/nexus", label: "Resource manager — KEEP / STOP / ON-DEMAND", group: "LiTT" },
  { id: "/settings", label: "Shell settings", group: "LiTT" },
  { id: "/run", label: "Run arbitrary command", group: "SHELL" },
  { id: "/route", label: "Routing information", group: "SHELL" },
  { id: "/providers", label: "Provider health", group: "SHELL" },
  { id: "/menu", label: "Open the command menu", group: "SHELL" },
  { id: "/palette", label: "Open the command palette", group: "SHELL" },
  { id: "/litt", label: "Return to LiTT conversation", group: "SHELL" },
  { id: "/clear", label: "Clear transcript", group: "SHELL", shortcut: "Ctrl+L" },
  { id: "/help", label: "Commands", group: "SHELL", shortcut: "?" },
  { id: "/exit", label: "Exit LiTT", group: "SHELL" },
];
