/**
 * Composer — the single input line of the LiTT shell — the product's
 * center of gravity.
 *
 * ```
 *   │ › What's slowing down my PC?▌          ← focused (cursor blinks)
 *   │ › Ask LiTT anything...                 ← idle (placeholder)
 *   │ › LiTT is working…          Esc to stop ← busy (no cursor)
 * ```
 *
 * The thin brand left accent + `›` prompt + software cursor are the
 * ONLY focus signals — no loud box, no glow. The native terminal cursor
 * stays hidden (Ink hides it); this component renders its own
 * blinking `▌` at the actual caret position.
 *
 * Owns ALL printable key handling (no ink-text-input) so the shell has
 * one keyboard truth:
 *   - typing `/`                → plain text in the draft (Enter submits
 *                                 the slash command through the normal
 *                                 onSubmit/controller path — the full
 *                                 command palette is Ctrl+K, app-level)
 *   - typing `@` on empty draft → opens the context picker
 *   - Enter                     → submit
 *   - Esc                       → clear the draft
 *   - Tab                       → falls through to the app handler (Plan/Act)
 *   - ↑↓                        → command history (when idle)
 *
 * The draft lives in the CockpitStore (composerValue) so the / and @
 * overlays can read and extend it, then the composer restores it on
 * close (the store holds it — the composer never loses focus content).
 */

import React, { useCallback, useEffect, useRef } from "react";
import { Box, Text, useInput } from "ink";
import * as fs from "fs";
import { normalizeKey, type KeyInfo } from "../input-keys.js";
import {
  applyKeyEvent, graphemeToCodeUnit, splitGraphemes,
  type ComposerState,
} from "../composer-editor.js";
import { COLORS } from "../colors.js";
import { useCursorBlink } from "../use-cursor-blink.js";
import { isReducedMotion } from "../motion.js";
import { deriveFocusState } from "../focus-state.js";
import { composerCopy, isBusyState, isFailureState, type RuntimeState } from "../runtime-state.js";
import { filterSlashCommands, SlashCommandPanel } from "./slash-command-panel.js";
import { PASTE_NEWLINE_SENTINEL } from "../../lib/mouse-input.js";
import { AttachmentBar } from "../attachment-bar.js";
import type { PendingAttachment } from "../cockpit-store.js";

// ─── Debug instrumentation for first-input tracing ────────────────
// Set LITT_INPUT_DEBUG=1 to trace the first several key events to a
// file (LITT_INPUT_DEBUG_FILE, default /sdcard/litt-input-debug.log on
// mobile, or ./litt-input-debug.log elsewhere). This does NOT write to
// stdout/stderr so it never corrupts the Ink render.
const INPUT_DEBUG = process.env.LITT_INPUT_DEBUG === "1";
const INPUT_DEBUG_FILE = process.env.LITT_INPUT_DEBUG_FILE
  ?? (process.platform === "android" ? "/sdcard/litt-input-debug.log" : "./litt-input-debug.log");
let inputDebugCount = 0;
// Cap is env-tunable because a whole test file shares one process: the first
// 50 events can all be consumed by earlier tests, hiding the keys under
// investigation. Default stays 50.
const INPUT_DEBUG_MAX = Number(process.env.LITT_INPUT_DEBUG_MAX ?? "") || 50;
function debugInput(msg: string): void {
  if (!INPUT_DEBUG) return;
  if (inputDebugCount >= INPUT_DEBUG_MAX) return;
  inputDebugCount++;
  try {
    const line = `[${new Date().toISOString()}] #${inputDebugCount} ${msg}\n`;
    fs.appendFileSync(INPUT_DEBUG_FILE, line);
  } catch { /* ignore — debug only */ }
}

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  onNavigateHistory: (direction: "up" | "down") => string | null;
  /**
   * Legacy palette hook — the composer no longer opens the palette by
   * itself (typing "/" is plain input). Ctrl+K at the app level is the
   * explicit command-palette entry point. Kept for call-site
   * compatibility; unused inside the component.
   */
  onOpenPalette?: (query: string) => void;
  /** Legacy palette-close hook — unused inside the component (see onOpenPalette). */
  onClosePalette?: () => void;
  /** Opens the context picker, seeded with the partial query. */
  onOpenContext: (query: string) => void;
  /** Opens the failure details overlay when the mission has failed. */
  onOpenFailureView?: () => void;
  disabled: boolean;
  /** True while a mission/chat is processing — composer shows a live indicator. */
  busy?: boolean;
  /**
   * The ONE authoritative runtime state (runtime-state.ts). When provided
   * it outranks the raw busy/disabled flags: the composer copy matches the
   * footer exactly — "LiTT is working… Esc to stop" while running,
   * "Approval required above" (gold) while an approval is pending, and an
   * editable input the moment execution reaches a terminal state.
   */
  runtimeState?: RuntimeState;
  /** Persisted terminal-failure runtime state — keeps the `v View`
   *  shortcut available after holoState decays to IDLE. */
  failureState?: RuntimeState | null;
  /** True when the transcript is scrolled into history (not live). */
  scrolled?: boolean;
  /** Focus epoch from the store — caret restarts ONCE per transition. */
  focusEpoch?: number;
  /** Typing while scrolled returns the transcript to live + restores focus. */
  onReturnToLive?: () => void;
  /** Messages accepted during the active run, waiting to be sent. */
  queuedCount?: number;
  /** Files attached for the next submit (the attachment indicator). */
  attachments?: readonly PendingAttachment[];
  /** Terminal width — the indicator adapts its chips to it. */
  columns?: number;
}

export function Composer({
  value, onChange, onSubmit, onNavigateHistory,
  onOpenContext, onOpenFailureView, disabled, busy, runtimeState, failureState, scrolled, focusEpoch, onReturnToLive,
  queuedCount = 0, attachments = [], columns = 80,
}: ComposerProps): React.ReactElement {
  // The derived runtime state is the single copy authority. The raw
  // busy/disabled flags only apply when no runtime state was provided
  // (legacy callers / tests).
  const runtime: RuntimeState = runtimeState
    ?? (disabled ? "waiting_for_approval" : busy ? "running" : "idle");
  const copy = composerCopy(runtime);
  // Input stays available during inference and tool execution (owner
  // requirement 2026-12-08): the operator types the next message while
  // LiTT works and Enter queues it. Only a pending approval owns the
  // keyboard — the approval panel answers a/d/Esc for that keypress.
  const approvalOwnsKeys = runtime === "waiting_for_approval";
  // Input acceptance is owned by `runtime` alone — NOT by the raw `disabled`
  // flag. `disabled` stays true from the moment a turn starts until the idle
  // timer fires (settle() schedules IDLE ~1.5s after the answer lands), while
  // runtimeState is already "completed" in that window and isBusyState() is
  // false for it. Consulting `disabled` here therefore dropped exactly the
  // first keystroke an operator typed immediately after a response — measured
  // on the cockpit suite: `input="o" disabled=true value=""` was discarded and
  // the draft became "k thanks". Typing during a run is supported by design
  // (Enter queues), and only a pending approval owns the keyboard.
  const inputLocked = approvalOwnsKeys;

  const [caret, setCaret] = React.useState(() => {
    // Initialize caret in grapheme coordinates. A code-unit split would
    // overshoot on a restored draft containing emoji, putting the caret
    // past the end before the first keystroke.
    return splitGraphemes(value).length;
  });
  const [slashSelection, setSlashSelection] = React.useState(0);
  const slashSelectionRef = useRef(0);
  const slashCommands = filterSlashCommands(value);
  useEffect(() => {
    const next = Math.min(slashSelectionRef.current, Math.max(0, slashCommands.length - 1));
    slashSelectionRef.current = next;
    setSlashSelection(next);
  }, [value, slashCommands.length]);

  // ─── Focus ownership — ONE authority (focus-state.ts) ────────────
  // The composer renders its caret and runs its blink timer ONLY from
  // this derivation. Stream chunks, timer ticks, and status updates
  // never re-assert focus; only genuine transitions (overlay close,
  // run settle, return-to-live) restart the caret via the epoch.
  const focus = deriveFocusState({
    overlayActive: false, // the composer only renders when no overlay is open
    // Busy no longer locks the composer, so it is no longer a focus
    // reason — the caret follows the operator's typing during a run and
    // stays SOLID (blink below) so Android text selection survives the
    // stream repaints.
    busy: inputLocked,
    approvalActive: approvalOwnsKeys,
    scrolled: !!scrolled,
  });
  // Android text selection is cancelled by periodic Ink repaints.
  // Reduced motion (Termux default, or LITT_REDUCED_MOTION=1) keeps the
  // software caret solid so long-press Copy/Share stays stable.
  const cursor = useCursorBlink(
    550,
    700,
    focus.blinkEnabled && !isReducedMotion() && !isBusyState(runtime),
    focusEpoch ?? null,
  );

  const valueRef = useRef(value);
  const caretRef = useRef(caret);
  useEffect(() => { caretRef.current = caret; }, [caret]);

  // ─── Caret reconciliation with the controlled value ───────────────
  //
  // `value` is owned by the parent, and the cockpit writes it from
  // OUTSIDE this component on several paths: the submit handler clears
  // the draft, the command palette clears it, a failed submit restores
  // it, and attachToken/restoreSession replace it wholesale.
  //
  // The caret is this component's own state, so an external write used
  // to leave it pointing at the previous offset. With the draft cleared
  // and the caret still at, say, 5, the next Backspace decremented a
  // past-the-end caret and changed nothing — the reported "the first
  // Backspace after I send a message does nothing."
  //
  // Every edit this component makes assigns valueRef.current
  // synchronously before calling onChange, so `value !== valueRef.current`
  // on a render means the write came from somewhere else. That is the
  // signal to re-home the caret at the end of the new text, which is
  // what a programmatic set does in any editor.
  useEffect(() => {
    if (value === valueRef.current) return;
    valueRef.current = value;
    const end = splitGraphemes(value).length;
    caretRef.current = end;
    setCaret(end);
  }, [value]);
  const disabledRef = useRef(disabled);
  useEffect(() => { disabledRef.current = disabled; }, [disabled]);
  const scrolledRef = useRef(scrolled);
  useEffect(() => { scrolledRef.current = scrolled; }, [scrolled]);

  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);
  const onSubmitRef = useRef(onSubmit);
  useEffect(() => { onSubmitRef.current = onSubmit; }, [onSubmit]);
  const onNavigateHistoryRef = useRef(onNavigateHistory);
  useEffect(() => { onNavigateHistoryRef.current = onNavigateHistory; }, [onNavigateHistory]);
  const onOpenContextRef = useRef(onOpenContext);
  useEffect(() => { onOpenContextRef.current = onOpenContext; }, [onOpenContext]);
  const onOpenFailureViewRef = useRef(onOpenFailureView);
  useEffect(() => { onOpenFailureViewRef.current = onOpenFailureView; }, [onOpenFailureView]);
  const onReturnToLiveRef = useRef(onReturnToLive);
  useEffect(() => { onReturnToLiveRef.current = onReturnToLive; }, [onReturnToLive]);
  const pokeRef = useRef(cursor.poke);
  useEffect(() => { pokeRef.current = cursor.poke; }, [cursor.poke]);

  useInput(useCallback((input: string, key: KeyInfo) => {
    // Debug: trace first key events for first-backspace investigation
    debugInput(`useInput input=${JSON.stringify(input)} key.backspace=${key.backspace} key.return=${key.return} key.escape=${key.escape} key.ctrl=${key.ctrl} key.meta=${key.meta} disabled=${disabledRef.current} value=${JSON.stringify(valueRef.current)} caret=${caretRef.current}`);

    if (inputLocked) {
      debugInput(`SKIPPED: approval owns the keyboard`);
      return;
    }

    let evt = normalizeKey(input, key);
    debugInput(`normalized: kind=${evt.kind} raw=${JSON.stringify(evt.raw ?? "")} text=${JSON.stringify(evt.text ?? "")}`);

    // Handle non-editing keys first (they have side effects).
    switch (evt.kind) {
      case "SUBMIT": {
        const commands = filterSlashCommands(valueRef.current);
        // An EXACT no-argument command submits immediately — "/exit" +
        // Enter must run /exit, not "accept" it into "/exit " and wait
        // for a second Enter. Commands that take arguments keep the
        // accept-then-type flow ("/fix" + Enter → "/fix " ready for the
        // problem description). Arg-taking is derived from the display
        // string: "/run <cmd>" has args, "/exit" does not.
        const exactEntry = commands.find((e) => e.command === valueRef.current);
        const exactIsNoArg = exactEntry != null && exactEntry.display === exactEntry.command;
        if (commands.length > 0 && !exactIsNoArg) {
          const selected = commands[Math.min(slashSelectionRef.current, commands.length - 1)];
          const accepted = `${selected.command} `;
          onChangeRef.current(accepted);
          valueRef.current = accepted;
          const end = splitGraphemes(accepted).length;
          caretRef.current = end;
          setCaret(end);
          slashSelectionRef.current = 0;
          setSlashSelection(0);
          pokeRef.current();
          return;
        }
        const text = valueRef.current.trim();
        if (!text) return;
        onSubmitRef.current(text);
        return;
      }
      case "ESCAPE": {
        // Esc during a run is the app's STOP shortcut — it must never eat
        // the draft the operator typed while waiting. The text survives
        // the interruption, ready to send.
        if (!isBusyState(runtime) && valueRef.current) {
          onChangeRef.current("");
          setCaret(0);
          valueRef.current = "";
          caretRef.current = 0;
          pokeRef.current();
        }
        return;
      }
      case "TAB":
      case "SHIFT_TAB": {
        const commands = filterSlashCommands(valueRef.current);
        if (commands.length > 0) {
          const delta = evt.kind === "SHIFT_TAB" ? -1 : 1;
          const next = (slashSelectionRef.current + delta + commands.length) % commands.length;
          slashSelectionRef.current = next;
          setSlashSelection(next);
        }
        return;
      }
      case "UP":
      case "DOWN": {
        // An open slash-command panel owns Up/Down — move the highlight
        // (wrapping, same as Tab) instead of recalling input history.
        // History recall only happens when no menu is open.
        const commands = filterSlashCommands(valueRef.current);
        if (commands.length > 0) {
          const delta = evt.kind === "UP" ? -1 : 1;
          const next = (slashSelectionRef.current + delta + commands.length) % commands.length;
          slashSelectionRef.current = next;
          setSlashSelection(next);
          return;
        }
        const prev = onNavigateHistoryRef.current(evt.kind === "UP" ? "up" : "down");
        if (prev !== null) {
          onChangeRef.current(prev);
          setCaret(prev.length);
          valueRef.current = prev;
          caretRef.current = prev.length;
          pokeRef.current();
        }
        return;
      }
      case "INSERT_TEXT": {
        // Bracketed-paste plumbing (mouse-input.ts) translates pasted
        // line breaks to a private-use sentinel so Ink never sees a
        // bare "\n" that its keypress parser would read as Enter. Map it
        // back to a real newline HERE so the draft keeps multiline paste
        // with indentation — still inserted literally, never submitted.
        if (evt.text != null && evt.text.includes(PASTE_NEWLINE_SENTINEL)) {
          evt = { ...evt, text: evt.text.split(PASTE_NEWLINE_SENTINEL).join("\n") };
        }

        // Failure-view shortcut: pressing "v" on an empty draft while the
        // mission is in a terminal failure state opens the failure details
        // overlay. This makes the status bar's `v View` hint functional
        // without swallowing "v" as typed input.
        if (evt.text === "v" && valueRef.current === ""
          && (isFailureState(runtime) || (failureState != null && isFailureState(failureState)))
          && onOpenFailureViewRef.current) {
          onOpenFailureViewRef.current();
          return;
        }

        // Typing while scrolled into history is an explicit "I'm back in
        // the composer" signal — return to live.
        if (scrolledRef.current) onReturnToLiveRef.current?.();

        // Pasted or coalesced text is inserted LITERALLY — never
        // auto-submitted. A chunk ending in a newline used to submit the
        // head as a command, which executed pasted shell commands without
        // review (owner acceptance 2026-12-04). The draft now keeps the
        // full text — newlines and indentation preserved — and the user
        // submits explicitly with Enter.

        // Apply through the grapheme-safe editor.
        const state: ComposerState = { text: valueRef.current, caret: caretRef.current };
        const next = applyKeyEvent(state, evt);
        onChangeRef.current(next.text);
        setCaret(next.caret);
        valueRef.current = next.text;
        caretRef.current = next.caret;
        slashSelectionRef.current = 0;
        setSlashSelection(0);
        pokeRef.current();

        // Slash commands are plain composer input — typing "/" does NOT
        // open the full command palette. Ctrl+K at the app level is the
        // explicit palette entry point; pressing Enter submits a slash
        // command normally.
        //
        // The @ context picker only opens on the FIRST "@" character typed
        // on an empty draft. Subsequent characters just extend the draft.
        if (evt.text === "@" && valueRef.current === "@") {
          onOpenContextRef.current("");
        }
        return;
      }
      case "CANCEL":
      case "PAGE_UP":
      case "PAGE_DOWN":
        // These are handled by the app-level handler, not the composer.
        return;
      default: {
        // Editing keys: BACKSPACE, DELETE, DELETE_WORD_LEFT,
        // DELETE_TO_START, DELETE_TO_END, MOVE_LEFT, MOVE_RIGHT,
        // MOVE_HOME, MOVE_END — all go through the grapheme-safe editor.
        const state: ComposerState = { text: valueRef.current, caret: caretRef.current };
        const next = applyKeyEvent(state, evt);
        debugInput(`edit: kind=${evt.kind} before=${JSON.stringify(state.text)}@${state.caret} after=${JSON.stringify(next.text)}@${next.caret} changed=${next.text !== state.text || next.caret !== state.caret}`);
        if (next.text !== state.text || next.caret !== state.caret) {
          onChangeRef.current(next.text);
          setCaret(next.caret);
          valueRef.current = next.text;
          caretRef.current = next.caret;
          pokeRef.current();
        }
        return;
      }
    }
  }, [runtime, failureState]));

  const placeholder = "Ask LiTT anything...";
  // The software caret exists ONLY when the composer is genuinely the
  // active interaction target (idle + live). Busy, overlay, approval,
  // and scrolled-history states never manufacture a fake caret.
  const cursorVisible = focus.showCaret && cursor.visible;

  // Right-hand hint: while busy with a live draft the line advertises the
  // queue action instead of silently promising only "Esc to stop".
  const hint = isBusyState(runtime) && queuedCount > 0
    ? `${queuedCount} queued · Esc to stop`
    : value.length > 0 && isBusyState(runtime)
      ? "Enter to queue · Esc to stop"
      : (copy?.hint ?? null);

  const renderInput = () => {
    // Busy copy shares the line with a live draft. Replacing the draft
    // with "LiTT is working…" hid every keystroke typed during inference
    // (measured 2026-12-08) — the copy now only owns an empty line.
    if (copy && value.length === 0) {
      // Busy copy comes from the ONE runtime state — identical wording to
      // the footer derivation, gold only for approvals.
      return copy.gold
        ? <Text color={COLORS.gold}>{copy.text}</Text>
        : <Text dimColor>{copy.text}</Text>;
    }
    // Convert grapheme caret to code-unit index for rendering
    const codeUnitCaret = graphemeToCodeUnit(value, caret);
    const before = value.slice(0, codeUnitCaret);
    const after = value.slice(codeUnitCaret);
    if (value.length === 0) {
      return (
        <>
          <Text color={COLORS.brand} bold>{cursorVisible ? "▌" : " "}</Text>
          <Text dimColor>{placeholder}</Text>
        </>
      );
    }
    return (
      <Text color={COLORS.text}>
        {before}
        <Text color={COLORS.brand} bold>{cursorVisible ? "▌" : " "}</Text>
        {after}
      </Text>
    );
  };

  return (
    <Box flexDirection="column">
      <SlashCommandPanel commands={slashCommands} selectedIndex={slashSelection} />
      <Box flexDirection="row">
        <Box flexGrow={1}>
          {/* The prompt glyph is the lime brand accent: purple stays the
              identity color (mark, wordmark, mode) while lime marks the one
              place the operator is actually typing. Approval gold still
              outranks both. */}
          <Text bold color={copy?.gold ? COLORS.gold : value.startsWith("/") ? COLORS.info : value.startsWith("@") ? COLORS.secondaryBright : COLORS.lime}>› </Text>
          {renderInput()}
        </Box>
        {hint && (
          <Text dimColor>{hint}</Text>
        )}
      </Box>
      {/* The hint row is SHARED, never added: attachments, then the
          COMMAND/CONTEXT mode hint. Painting attachments here keeps the
          frame height identical whether or not files are attached. */}
      {attachments.length > 0 && !value.startsWith("/") && !value.startsWith("@") && !copy ? (
        <AttachmentBar attachments={attachments} columns={columns} />
      ) : (value.startsWith("/") || value.startsWith("@")) && !copy ? (
        <Text dimColor>  {value.startsWith("/") ? "COMMAND" : "CONTEXT"}</Text>
      ) : null}
    </Box>
  );
}
