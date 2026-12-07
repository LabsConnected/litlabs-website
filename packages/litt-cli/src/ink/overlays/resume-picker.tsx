/**
 * ResumePicker — the /resume overlay.
 *
 * Recent LiTT sessions (persisted via lib/session-store.ts). Selecting
 * one restores the transcript, workspace, branch, mode, and model route.
 *
 * Keys: ↑↓ select · Enter restore · Esc close
 */

import React, { useCallback, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useOverlayKeyboard } from "../overlay-manager.js";
import { isEnter, isEscape, isUpArrow, isDownArrow } from "../keyboard-utils.js";
import { COLORS } from "../colors.js";
import { resumeLabels, timeAgo, type SessionSnapshot } from "../../lib/session-store.js";

export interface ResumePickerProps {
  sessions: SessionSnapshot[];
  onSelect: (session: SessionSnapshot) => void;
  onCancel: () => void;
}

export function ResumePicker({ sessions, onSelect, onCancel }: ResumePickerProps): React.ReactElement {
  const [selectedIdx, setSelectedIdx] = useState(0);

  // Authoritative selection.
  //
  // Arrow keys and Enter can arrive in ONE stdin chunk — SSH/Termux
  // coalesce bytes and key repeat bursts — and Ink dispatches every
  // keypress in that chunk before React re-renders. A handler reading
  // `selectedIdx` from its closure therefore saw the value from BEFORE the
  // arrows, so Enter restored a different conversation than the row the
  // operator had just highlighted. The ref is written synchronously on
  // every move, so Enter always acts on the visible selection.
  const selectedRef = useRef(0);

  const move = useCallback((delta: number) => {
    if (sessions.length === 0) return;
    const next = Math.max(0, Math.min(sessions.length - 1, selectedRef.current + delta));
    selectedRef.current = next;
    setSelectedIdx(next);
  }, [sessions.length]);

  useOverlayKeyboard("resume-picker", useCallback((input, key) => {
    if (isUpArrow(key)) {
      move(-1);
    } else if (isDownArrow(key)) {
      move(1);
    } else if (isEnter(key, input)) {
      if (sessions.length === 0) return;
      const idx = Math.max(0, Math.min(sessions.length - 1, selectedRef.current));
      const chosen = sessions[idx];
      if (chosen) onSelect(chosen);
    } else if (isEscape(key, input)) {
      onCancel();
    }
  }, [move, sessions, onSelect, onCancel]));

  // Identical opening lines are common (the same prompt run twice). Those
  // rows carry a short id suffix so the operator can tell them apart — and
  // quote the id back with /resume <id>.
  const labels = useMemo(() => resumeLabels(sessions), [sessions]);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLORS.brand} paddingX={2} paddingY={1}>
      <Box marginBottom={1}>
        <Text bold color={COLORS.brand}>RECENT</Text>
      </Box>

      {sessions.length === 0 ? (
        <Text dimColor>No saved sessions yet. Run a conversation and it will be saved here.</Text>
      ) : (
        // Scroll window — selection must stay visible. Previously only
        // the first 10 rendered while the cursor could roam the whole
        // list, hiding the highlight and allowing Enter on invisible rows.
        (() => {
          const VISIBLE = 10;
          const clamped = Math.min(selectedIdx, sessions.length - 1);
          const maxStart = Math.max(0, sessions.length - VISIBLE);
          const start = Math.min(Math.max(0, clamped - Math.floor(VISIBLE / 2)), maxStart);
          return sessions.slice(start, start + VISIBLE).map((s, offset) => {
            const idx = start + offset;
            const isSelected = idx === clamped;
            return (
              <Box key={s.id}>
                <Text color={isSelected ? COLORS.brand : undefined}>{isSelected ? ">" : " "}</Text>
                <Text color={COLORS.success} bold={isSelected}>{timeAgo(s.updatedAt).padEnd(4)}</Text>
                <Text color={isSelected ? COLORS.brand : COLORS.text} bold={isSelected}>  {labels[idx]}</Text>
              </Box>
            );
          });
        })()
      )}

      <Box marginTop={1}>
        <Text dimColor>↑↓ select · Enter restore · Esc close</Text>
      </Box>
    </Box>
  );
}
