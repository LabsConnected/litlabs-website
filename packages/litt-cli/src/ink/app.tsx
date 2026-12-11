/**
 * CockpitApp — the LiTT shell composition root.
 *
 * Minimal surface (everything powerful stays available; almost nothing
 * is visible until you need it):
 *
 *   ⚡ LiTT                                  LOCAL        ← header (1 line)
 *   (Welcome | transcript + semantic feed + DONE)
 *   › Ask LiTT anything...                                ← composer
 *   ─────────────────────────────────────────────────────
 *   LiTT Auto → GPT-5.6              ○ Plan   ● Act       ← status bar
 *   litlabs-website · main · LOCAL          clean
 *
 * Overlays (/ palette, @ picker, /diff, /ship, /workspace, /resume,
 * model center, help) take the screen above this. The RuntimeStore
 * remains the single authority underneath — the shell invents no state.
 *
 * Input system:
 *   OverlayKeyboardProvider — single dispatch: overlay owners get keys
 *   when open; otherwise ctrl/escape/tab go to the app shortcuts
 *   (F2/Ctrl+K/L/D/N/R/O, Tab=Plan/Act, ?=help) and printable chars go
 *   to the Composer's own useInput.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, useApp, useStdout } from "ink";
import { useCockpitStore } from "./cockpit-store.js";
import { useEventBridge } from "./event-bridge.js";
import { useCockpitController } from "./controller.js";
import { OverlayKeyboardProvider, type KeyboardHandler } from "./overlay-manager.js";
import { isCtrl, isRawF2, ctrlDAction } from "./keyboard-utils.js";
import { useTerminalSize } from "./use-terminal-size.js";
import { Header } from "./header.js";
import { fusionActivityFor } from "./fusion-brand.js";
import { LiTTShell } from "./shell/shell.js";
import { filterSlashCommands } from "./shell/slash-command-panel.js";
import { ApprovalUX } from "./approval-ux.js";
import { HelpOverlay } from "./help-overlay.js";
import { ModelPicker } from "./model-picker.js";
import { ModelCenter } from "./model-center.js";
import { CommandPalette, DEFAULT_ACTIONS } from "./command-palette.js";
import { ContextPicker } from "./overlays/context-picker.js";
import { DiffViewer } from "./overlays/diff-viewer.js";
import { WorkspacePicker } from "./overlays/workspace-picker.js";
import { ResumePicker } from "./overlays/resume-picker.js";
import { ShipFlow } from "./overlays/ship-flow.js";
import { FailureView } from "./overlays/failure-view.js";
import { ActivityHistoryOverlay } from "./overlays/activity-history.js";
import { hasOpenRouterKey, hasAnyNativeProviderKey, providerLabel } from "../lib/model-provider.js";
import {
  localRoutePolicy,
  pendingLocalBrainLabel,
  isLocalModelId,
} from "../lib/local-model-resolution.js";
import { probeLocalLane } from "../lib/local-lane.js";
import { MODEL_CATALOG } from "@litt/models";
import { deriveExecutionLocus } from "./status-context.js";
import { ModelRuntime } from "../lib/model-runtime.js";
import type { ModelChoice } from "../lib/model-routing.js";
import { applyBranchRefresh } from "../lib/project-state.js";
import { getDiffData, suggestCommitMessage } from "../lib/diff-view.js";
import { discoverWorkspaces } from "../lib/workspace-store.js";
import { listSessions } from "../lib/session-store.js";
import { useRunWatchdog } from "./use-run-watchdog.js";
import type { ApprovalBridge } from "./approval-bridge.js";
import type { SessionEventBridge } from "./session-event-bridge.js";
import type { RuntimeSession } from "../lib/runtime-session.js";
import type { RuntimeClient } from "../lib/runtime-client.js";
import { onMouseWheel, onTerminalTap, requestClipboardPaste } from "../lib/mouse-input.js";
import { isMobileTerminal } from "../lib/terminal-platform.js";

export interface CockpitAppProps {
  session: RuntimeSession;
  client: RuntimeClient | null;
  approvalBridge: ApprovalBridge;
  sessionBridge: SessionEventBridge;
  project: string;
  branch: string;
  model: string;
  cwd: string;
  mode: string;
  gitModified: number;
  gitUntracked: number;
  /** Auth email for header display (null when unknown). */
  authEmail?: string | null;
  /** Whether the user is signed in. */
  signedIn?: boolean;
}

export function CockpitApp({
  session, client, approvalBridge, sessionBridge,
  project, branch, cwd, mode, gitModified, gitUntracked,
  authEmail, signedIn,
}: CockpitAppProps): React.ReactElement {
  const { exit } = useApp();
  const store = useCockpitStore();
  const { stdout } = useStdout();
  useEventBridge(client, store, sessionBridge);

  // ─── Canonical ModelRuntime — ONE instance for the whole app ───
  const [modelRuntime] = useState(() => new ModelRuntime(store.state.executionTarget === "remote"));

  // Local provider truth comes from a real Ollama probe, not merely
  // the presence of an endpoint environment variable. The full lane
  // status is kept so the header can show an honest lane state
  // (ready / pending / unreachable) rather than a bare boolean.
  const [localModelReady, setLocalModelReady] = useState(false);
  const [localLaneReason, setLocalLaneReason] = useState<string | null>(null);
  const [localLaneProbed, setLocalLaneProbed] = useState(false);
  // Which network tier answered the probe. This — not the config flag —
  // is what makes the status bar's execution locus truthful: a phone
  // pointed at its PC reports PC-ASSISTED, not LOCAL.
  const [localLaneRoute, setLocalLaneRoute] = useState<"local" | "lan" | "tailscale" | null>(null);

  useEffect(() => {
    if (store.state.executionTarget !== "local") {
      setLocalModelReady(false);
      setLocalLaneReason(null);
      setLocalLaneProbed(false);
      setLocalLaneRoute(null);
      return;
    }

    let cancelled = false;

    void probeLocalLane().then((status) => {
      if (!cancelled) {
        setLocalModelReady(status.available);
        setLocalLaneReason(status.reason);
        setLocalLaneProbed(true);
        setLocalLaneRoute(status.route ?? null);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [store.state.executionTarget]);

  const controller = useCockpitController({
    session, store, approvalBridge, sessionBridge,
    onExit: () => exit(), projectName: project, branch: store.state.branch, modelRuntime,
    client, signedIn,
  });
  const { submit, handleApproval } = controller;

  // Wire the idle-SIGINT persist hook (installSigintHandler() itself is
  // called by the command entrypoint before this component mounts — see
  // commands/cockpit.ts). Read dynamically by RuntimeSession at signal
  // time, so install order relative to that call doesn't matter.
  useEffect(() => {
    session.setOnPersistBeforeExit(() => controller.persistSession());
    return () => {
      session.setOnPersistBeforeExit(null);
    };
  }, [session, controller]);

  // Seed shell context from the launcher (once). After that, /workspace
  // and branch refreshes own these via the store.
  useEffect(() => {
    store.actions.setWorkspace({
      project: project || store.state.project,
      cwd: cwd || store.state.cwd,
      branch: branch && branch !== "unknown" ? branch : store.state.branch,
      gitModified,
      gitUntracked,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mode prop → session + store (initial).
  useEffect(() => {
    if (mode === "plan" || mode === "act") {
      store.actions.setMode(mode);
      session.setMode(mode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Branch refresh from the same cwd the tools use — one source of truth.
  useEffect(() => {
    if (branch && branch !== "unknown") {
      store.actions.setBranch(branch);
    }
    applyBranchRefresh(session.getCwd(), store.actions.setBranch, store.state.branch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  // Responsive layout — the shell adapts but never reflows content.
  useTerminalSize(stdout);

  // executionTarget is the source of truth for whether the model path is
  // usable. In LOCAL mode, the local daemon (Ollama/LM Studio) is the ONLY
  // provider lane — cloud/BYOK keys are NOT considered available. In REMOTE
  // mode, the server holds all keys and the model path is always usable.
  const modelReady = store.state.executionTarget === "remote" || localModelReady;
  // The brain badge must never advertise a model this session cannot
  // call. Resolving the local model needs a probe, so until it lands a
  // LOCAL-required session shows a neutral placeholder rather than the
  // persisted remote selection — that stale label is what read
  // "MiniMax M3 (Free)" in a cockpit whose only lane was Ollama.
  // Show what ACTUALLY served, not the persisted pick. Before the first
  // run activeModel is null and the configured selection is the only
  // signal; after a local run it is the installed daemon tag. Without
  // this, a persisted "gpt-5.6-sol" kept rendering "GPT-5.6 Sol" in a
  // cockpit whose only lane was Ollama.
  const displayModelId = store.state.activeModel ?? store.state.selectedModel;
  const brain = pendingLocalBrainLabel(
    localRoutePolicy({
      executionTarget: store.state.executionTarget,
      localOnly: store.state.localOnly,
      signedIn,
      requestedLocalModel: process.env.LITT_MODEL?.trim()
        || (isLocalModelId(displayModelId) ? displayModelId : null),
      hasCloudCredential: hasOpenRouterKey() || hasAnyNativeProviderKey(),
    }),
    displayModelId,
  ) ?? modelRuntime.brainLabel(store.state.routingMode, displayModelId);
  // Source truth: show the REAL served provider (from the last run's
  // adapter) AND where it executed. In LOCAL mode, the only provider is
  // the local daemon (Ollama/LM Studio) — never OpenRouter/BYOK. In
  // REMOTE mode, the server executes the model call.
  const executionSuffix = store.state.executionTarget === "remote" ? "REMOTE" : "LOCAL";

  // ─── Status strip truth (status-context.ts) ────────────────────
  // Model/provider: what actually served (active*) with the configured
  // label only as the pre-first-run placeholder. Locus: the configured
  // target plus the lane tier that answered the probe. Context window:
  // the catalog value for the active model — null (omitted) when unknown.
  const statusLocus = deriveExecutionLocus({
    executionTarget: store.state.executionTarget,
    laneRoute: localLaneRoute,
    laneReady: localModelReady,
  });
  const statusProvider = store.state.activeProvider
    ? providerLabel(store.state.activeProvider)
    : null;
  const statusContextWindow = useMemo(() => {
    const id = store.state.activeModel ?? store.state.selectedModel;
    if (!id) return null;
    const hit = MODEL_CATALOG.find((m) =>
      m.canonicalId === id || m.openRouterModelId === id
      || m.providerModelId === id || m.displayName === id);
    return hit?.contextWindow ?? null;
  }, [store.state.activeModel, store.state.selectedModel]);
  const source = store.state.activeProvider
    ? `${providerLabel(store.state.activeProvider)} • ${executionSuffix}`
    : store.state.executionTarget === "remote"
      ? "REMOTE (server-executed)"
      : modelReady && localModelReady ? "Local Ollama ✓"
    : "No local model";

  // ─── Overlay data (computed on open, memoized until close) ──────
  const overlay = store.state.overlay;
  const diffData = useMemo(() => {
    if (overlay !== "diff-viewer" && overlay !== "ship") return null;
    return getDiffData(store.state.cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlay, store.state.cwd, controller.diffRefreshKey]);


  const workspaces = useMemo(() => {
    if (overlay !== "workspace-picker") return [];
    return discoverWorkspaces(store.state.cwd);
  }, [overlay, store.state.cwd]);

  const sessions = useMemo(() => {
    if (overlay !== "resume-picker") return [];
    return listSessions();
  }, [overlay]);

  const shipSuggested = useMemo(() => {
    if (overlay !== "ship" || !diffData) return "";
    return suggestCommitMessage(store.state.cwd, diffData.files);
  }, [overlay, diffData, store.state.cwd]);

  // ─── Execution watchdog — LITT_MAX_RUN_MS run timeout ──────────
  // One watchdog for the whole cockpit: armed while a run is
  // processing, disarmed when it settles. Firing performs the same
  // teardown as Esc (session cancel + remote model abort + UI reset)
  // and records a WATCHDOG activity so the operator sees why the run
  // was terminated instead of it hanging silently forever.
  //
  // `store`/`controller` are fresh objects every render — useRunWatchdog
  // keys the arm/disarm effect on runActive ONLY and reads the latest
  // teardown callbacks through a ref, so streamed updates can never
  // reset the countdown.
  const runActive = store.state.isProcessing
    || store.state.holoState === "RUNNING"
    || store.state.holoState === "UNDERSTANDING"
    || store.state.holoState === "PLANNING"
    || store.state.holoState === "READING"
    || store.state.holoState === "EDITING"
    || store.state.holoState === "TESTING"
    || store.state.holoState === "VERIFYING";
  useRunWatchdog(runActive, {
    cancelSession: () => session.cancel().then(() => undefined).catch(() => {}),
    cancelRemoteModel: () => controller.cancelRemoteModel(),
    resetUi: () => {
      store.actions.setIsProcessing(false);
      store.actions.setHoloState("IDLE");
      store.actions.clearMission();
      store.actions.clearToolProgress();
      store.actions.stopBusy();
    },
    recordFailure: (text) => {
      store.actions.addActivity({
        id: `act_${Date.now()}_watchdog`,
        ts: Date.now(),
        type: "error",
        tag: "WATCHDOG",
        semantic: "failed",
        text,
      });
    },
  });

  // ─── Queued messages ────────────────────────────────────────────
  // The composer accepts input during inference (owner requirement
  // 2026-12-08). Enter while a run is active QUEUES the message instead of
  // firing it into submit()'s re-entrancy guard, which used to drop it
  // with "Submit ignored". Queued text is released as soon as the active
  // run settles naturally; an explicit interruption holds it instead of
  // executing it behind the operator's back.
  const queuedRef = useRef<string[]>([]);
  const [queuedCount, setQueuedCount] = useState(0);

  // Full cancel of whatever is executing — shared by Esc, Ctrl+C, and
  // the approval panel's Esc ("deny + stop the mission"). Aborts the
  // agent loop, kills remote model streams and shell process trees, and
  // resolves any pending approval so nothing keeps running unheard.
  const cancelActiveWork = useCallback(() => {
    session.cancel().catch(() => {});
    // Also cancel an in-flight REMOTE model stream — session.cancel()
    // only stops local tool execution; the server-side model call
    // would otherwise keep running (and being billed) unheard.
    controller.cancelRemoteModel();
    // Abort the agent loop itself — a local-model loop must stop at
    // its next round boundary and terminate "cancelled", not finish
    // and finalize the mission as complete/failed.
    controller.cancelActiveRun();
    approvalBridge.cancel();
    store.actions.clearApproval();
    store.actions.setIsProcessing(false);
    store.actions.setHoloState("IDLE");
    store.actions.clearMission();
    store.actions.clearToolProgress();
    store.actions.stopBusy();
    // An interrupted run does NOT auto-send queued text — the operator
    // stopped deliberately. The first queued message goes back into the
    // composer so nothing typed is lost; the rest are reported, never
    // silently executed.
    const held = queuedRef.current;
    queuedRef.current = [];
    setQueuedCount(0);
    if (held.length > 0) {
      store.actions.setComposerValue(held[0]);
      store.actions.addActivity({
        id: `act_${Date.now()}_queue_held`,
        ts: Date.now(),
        type: "info",
        tag: "QUEUE",
        text: `Run stopped — ${held.length} queued message${held.length === 1 ? "" : "s"} not sent. ` +
          `The first is back in the composer.`,
      });
    }
  }, [session, controller, approvalBridge, store]);

  // ─── Mouse wheel → transcript scroll ────────────────────────────
  // Wheel notches arrive via the filtered stdin tap (lib/mouse-input)
  // as high-level events — they never touch the composer or overlays.
  // Each notch moves a few messages inside the fixed viewport.
  useEffect(
    () => onMouseWheel((direction) => store.actions.scrollWheel(direction)),
    [store.actions.scrollWheel],
  );

  // ─── Tap / resize → composer focus ──────────────────────────────
  // A tap is an explicit "I want to type": restore the caret. A terminal
  // resize is what Android sends when the soft keyboard opens or closes;
  // bumping the focus epoch here re-homes the caret after the keyboard
  // returns instead of leaving the composer looking dead.
  useEffect(() => onTerminalTap(() => store.actions.bumpFocus()), [store.actions.bumpFocus]);
  useEffect(() => {
    const onResize = () => store.actions.bumpFocus();
    process.stdout.on("resize", onResize);
    return () => { process.stdout.off("resize", onResize); };
  }, [store.actions.bumpFocus]);

  // ─── App shortcuts (only when no overlay owns the keyboard) ─────
  const appShortcutHandler = useCallback<KeyboardHandler>((input, key) => {
    if (isRawF2(input)) {
      store.actions.setOverlay("model-center");
      return;
    }
    // Transcript scroll — PgUp/PgDn/Home/End. Works even while busy
    // (browsing history during a run). Never steals Up/Down (history).
    if (key.pageUp) { store.actions.scrollPgUp(); return; }
    if (key.pageDown) { store.actions.scrollPgDn(); return; }
    if (key.home) { store.actions.scrollHome(); return; }
    if (key.end) { store.actions.scrollEnd(); return; }
    if (key.tab) {
      // The inline slash panel owns Tab while it has matches. Composer will
      // move the highlighted row; the global Plan/Act shortcut must stand
      // down for the same keypress.
      if (filterSlashCommands(store.state.composerValue).length > 0) return;
      // Tab → Plan/Act toggle. Never mid-processing.
      if (!store.state.isProcessing) controller.toggleMode();
      return;
    }
    // Esc while scrolled into history — return to the live conversation
    // and put the caret back in the composer. Reading a long inspection
    // answer must never be a trap: one Esc is the way out on every
    // keyboard (phones have no Ctrl+End), and it is the only behavior Esc
    // has when idle except the composer's own draft clear (next press).
    if (key.escape && !runActive && store.state.transcriptAnchor !== null) {
      store.actions.setTranscriptAnchor(null);
      store.actions.bumpFocus();
      return;
    }
    // Esc while working — cancel the active mission/chat (the composer
    // shows "Esc to stop"; this makes it true). Esc when idle is the
    // composer's own "clear draft" — the app handler ignores it here.
    if (key.escape && (store.state.isProcessing
      || store.state.holoState === "RUNNING" || store.state.holoState === "UNDERSTANDING"
      || store.state.holoState === "PLANNING"
      || store.state.holoState === "READING" || store.state.holoState === "EDITING"
      || store.state.holoState === "TESTING" || store.state.holoState === "VERIFYING")) {
      cancelActiveWork();
      return;
    }
    // Ctrl+Shift+V — paste the OS clipboard. With mouse reporting on, and
    // in Termux, the terminal's own paste gesture is unreliable inside a
    // full-screen TUI; this is the explicit path. The clipboard text is
    // injected as one bracketed paste, so multi-line content fills the
    // draft instead of submitting every line.
    if (key.ctrl && key.shift && (input === "v" || input === "V")) {
      requestClipboardPaste("keyboard");
      return;
    }
    // Termux's Ctrl+V is its native paste; requiring Shift made the plain
    // combination fall through as a latched Ctrl keypress. On a phone both
    // forms paste.
    if (key.ctrl && !key.shift && isMobileTerminal() && (input === "v" || input === "V")) {
      requestClipboardPaste("keyboard");
      return;
    }
    if (isCtrl(input, key, "c")) {
      if (store.state.holoState === "APPROVAL") {
        approvalBridge.cancel();
        store.actions.clearApproval();
        store.actions.setHoloState("IDLE");
      } else if (store.state.isProcessing
        || store.state.holoState === "RUNNING" || store.state.holoState === "UNDERSTANDING"
        || store.state.holoState === "PLANNING"
        || store.state.holoState === "READING" || store.state.holoState === "EDITING"
        || store.state.holoState === "TESTING" || store.state.holoState === "VERIFYING") {
        cancelActiveWork();
      } else {
        exit();
      }
    } else if (isCtrl(input, key, "k")) {
      store.actions.setOverlay("command-palette");
      store.actions.setOverlayQuery("");
    } else if (isCtrl(input, key, "l")) {
      // Ctrl+L — clear the transcript (and any active mission view).
      // Routes through the controller so the conversation id rotates
      // and the saved session on disk is preserved.
      controller.clearConversation();
    } else if (isCtrl(input, key, "d")) {
      // Ctrl+D — DIFF when a draft exists; EOF/exit on an empty composer.
      // store.composerValueRef is mirrored by setComposerValue at event
      // time, so the draft stays current even if this callback ran from a
      // handler ref that lagged a commit; persist before exit so the
      // session survives.
      if (ctrlDAction(store.composerValueRef.current) === "exit") {
        controller.persistSession();
        exit();
      } else {
        controller.openDiffViewer();
      }
    } else if (isCtrl(input, key, "g")) {
      // Ctrl+G — expand/collapse the most recent activity entry's detail.
      // (Ctrl+E is the composer's move-to-end and must not be shadowed.)
      const last = store.state.activityLog[store.state.activityLog.length - 1];
      if (last) store.actions.toggleActivityExpanded(last.id);
    } else if (isCtrl(input, key, "n")) {
      controller.newSession();
    } else if (isCtrl(input, key, "r")) {
      store.actions.setOverlay("resume-picker");
    } else if (isCtrl(input, key, "o")) {
      // Ctrl+O — toggle execution details: expand/collapse the result
      // summaries of successful tool runs in the execution group.
      // (Workspace switching lives at /workspace and in the palette.)
      store.actions.toggleToolDetails();
    } else if (input === "?") {
      if (!store.state.isProcessing) store.actions.setOverlay("help");
    }
  }, [controller, session, store, approvalBridge, exit, cancelActiveWork, runActive]);

  const disabled = store.state.isProcessing
    || store.state.holoState === "RUNNING"
    || store.state.holoState === "UNDERSTANDING"
    || store.state.holoState === "PLANNING" || store.state.holoState === "READING"
    || store.state.holoState === "EDITING" || store.state.holoState === "TESTING"
    || store.state.holoState === "VERIFYING" || store.state.holoState === "APPROVAL";

  // One queued message is released each time a run settles to idle. The
  // loop runs inside the effect (submit() resolves only when the whole
  // turn ends), so a second message never races the first turn's teardown.
  useEffect(() => {
    if (runActive || queuedRef.current.length === 0) return;
    let cancelled = false;
    const drain = async () => {
      while (!cancelled && queuedRef.current.length > 0) {
        const next = queuedRef.current.shift() as string;
        setQueuedCount(queuedRef.current.length);
        try {
          await submit(next);
        } catch (err) {
          store.actions.addActivity({
            id: `act_${Date.now()}_queue_err`,
            ts: Date.now(),
            type: "error",
            tag: "QUEUE",
            text: `Queued message failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          break;
        }
      }
    };
    void drain();
    return () => { cancelled = true; };
  }, [runActive, submit, store]);

  const handleComposerSubmit = useCallback((value: string) => {
    if (runActive) {
      queuedRef.current.push(value);
      setQueuedCount(queuedRef.current.length);
      store.actions.setComposerValue("");
      store.actions.addActivity({
        id: `act_${Date.now()}_queued`,
        ts: Date.now(),
        type: "info",
        tag: "QUEUE",
        text: `Queued while LiTT is working (${queuedRef.current.length} waiting): ${value.slice(0, 80)}`,
      });
      return;
    }
    // Preserve the draft until submit is accepted. If submit throws
    // synchronously (before adding any chat message), the draft is
    // restored so the user doesn't lose their text.
    const draft = store.state.composerValue;
    void submit(value).catch((err) => {
      // submit() is async. Handle rejected promises explicitly; a
      // synchronous try/catch cannot catch errors from it.
      store.actions.setComposerValue(draft);
      store.actions.addActivity({
        id: `act_${Date.now()}_submit_err`,
        ts: Date.now(),
        type: "error",
        tag: "SUBMIT",
        text: `Submit failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    });
  }, [runActive, submit, store]);

  const handleModelSelect = useCallback((selected: ModelChoice) => {
    // Picking an explicit model switches routing to FIXED — in "auto" mode
    // cliModeToRouteOptions() ignores selectedModel entirely, so the pick
    // would never be honored ("models don't stick"). The choice persists
    // to ~/.litt/model-prefs.json via updateSelectedModel.
    store.actions.updateSelectedModel(selected.id);
    store.actions.updateRoutingMode("fixed");
    // The served model from the previous turn is no longer what the next
    // turn will use. Clearing it keeps the header and model center honest
    // — a stale "litt-coder:16k" beside a freshly picked model is exactly
    // the wrong-model identification this fixes.
    store.actions.setActiveModel(null);
    store.actions.setActiveProvider(null);
    store.actions.setOverlay("none");
    store.actions.setOverlayQuery("");
    store.actions.addActivity({
      id: `act_${Date.now()}_modelset`,
      ts: Date.now(),
      type: "info",
      tag: "MODEL",
      text: `Model set: ${selected.label} (${selected.id})`,
    });
  }, [store]);

  const handleRoutingModeSelect = useCallback((routing: typeof store.state.routingMode) => {
    store.actions.updateRoutingMode(routing);
    store.actions.setOverlayQuery("");
  }, [store]);

  const handlePaletteSelect = useCallback((action: typeof DEFAULT_ACTIONS[number]) => {
    store.actions.setOverlay("none");
    store.actions.setOverlayQuery("");
    store.actions.setComposerValue("");
    submit(action.id);
  }, [store, submit]);

  const closeOverlay = useCallback(() => {
    store.actions.setOverlay("none");
    store.actions.setOverlayQuery("");
  }, [store]);

  const overlayOpen = overlay !== "none";

  // Feeds the Esc watchdog in OverlayKeyboardProvider: while a turn is
  // busy, an \x1b byte glued to text is treated as Esc + that text
  // (Ink's parser would otherwise merge it into meta-key and eat both).
  const busyRef = useRef(false);
  useEffect(() => {
    busyRef.current = store.state.isProcessing
      || store.state.holoState === "RUNNING" || store.state.holoState === "UNDERSTANDING"
      || store.state.holoState === "PLANNING" || store.state.holoState === "READING"
      || store.state.holoState === "EDITING" || store.state.holoState === "TESTING"
      || store.state.holoState === "VERIFYING" || store.state.holoState === "APPROVAL";
  }, [store.state.isProcessing, store.state.holoState]);

  return (
    <OverlayKeyboardProvider appShortcutHandler={appShortcutHandler} busyRef={busyRef}>
    <Box flexDirection="column" width="100%">
      {/* Header — the compact identity bar: mark + lane · target,
          project / branch, one divider. Diagnostic badges live in
          /status; real tool work shows in the transcript. */}
      <Header
        project={store.state.project}
        projectRoot={store.state.cwd}
        branch={store.state.branch}
        brain={brain}
        activeModel={store.state.activeModel}
        defaultSource={store.state.modelDefaultSource}
        providerLane={
          store.state.executionTarget === "remote"
            ? (store.state.activeProvider ? providerLabel(store.state.activeProvider) : "LiTT remote")
            : "Ollama"
        }
        laneReady={
          store.state.executionTarget === "remote"
            ? store.state.remoteRuntime === "connected"
            : localModelReady
        }
        laneError={
          store.state.executionTarget === "remote"
            ? (store.state.remoteRuntime === "error" ? "transport error" : null)
            : (localLaneProbed && !localModelReady ? (localLaneReason ?? "unavailable") : null)
        }
        connected={store.state.connected}
        executionTarget={store.state.executionTarget}
        locus={statusLocus}
        localRuntime={store.state.localRuntime}
        remoteRuntime={store.state.remoteRuntime}
        mode={store.state.mode}
        gitModified={store.state.gitModified}
        gitUntracked={store.state.gitUntracked}
        authEmail={authEmail}
        signedIn={signedIn}
        compact
        activity={fusionActivityFor(store.state.holoState, store.state.isProcessing)}
      />

      {/* Overlays take over the screen when open */}
      {overlayOpen ? (
        <>
          {overlay === "model-picker" && (
            <ModelPicker
              selectedModelId={store.state.selectedModel}
              routingMode={store.state.routingMode}
              onSelectModel={handleModelSelect}
              onSelectRoutingMode={handleRoutingModeSelect}
              onCancel={closeOverlay}
              activeModel={store.state.activeModel}
              source={source}
              modelRuntime={modelRuntime}
            />
          )}
          {overlay === "model-center" && (
            <ModelCenter
              routingMode={store.state.routingMode}
              selectedModelId={store.state.selectedModel}
              activeModel={store.state.activeModel}
              hasApiKey={modelReady}
              onCancel={closeOverlay}
              onSelectRoutingMode={handleRoutingModeSelect}
              onSelectModel={handleModelSelect}
              modelRuntime={modelRuntime}
            />
          )}
          {overlay === "command-palette" && (
            <CommandPalette
              actions={DEFAULT_ACTIONS}
              initialQuery={store.state.overlayQuery}
              onSelect={handlePaletteSelect}
              onCancel={closeOverlay}
              onSpace={closeOverlay}
            />
          )}
          {overlay === "context-picker" && (
            <ContextPicker
              cwd={store.state.cwd}
              initialQuery={store.state.overlayQuery}
              onSelect={controller.attachToken}
              onCancel={closeOverlay}
            />
          )}
          {overlay === "file-picker" && (
            <ContextPicker
              mode="files"
              cwd={store.state.cwd}
              initialQuery=""
              onSelect={controller.attachToken}
              onCancel={closeOverlay}
            />
          )}
          {overlay === "diff-viewer" && diffData && (
            <DiffViewer
              cwd={store.state.cwd}
              files={diffData.files}
              onClose={closeOverlay}
              onRevert={controller.revertFile}
              onOpen={controller.openFileInEditor}
              onAccept={controller.acceptDiff}
            />
          )}
          {overlay === "workspace-picker" && (
            <WorkspacePicker
              workspaces={workspaces}
              onSelect={controller.switchWorkspace}
              onCancel={closeOverlay}
            />
          )}
          {overlay === "resume-picker" && (
            <ResumePicker
              sessions={sessions}
              onSelect={controller.restoreSession}
              onCancel={closeOverlay}
            />
          )}
          {overlay === "ship" && diffData && (
            <ShipFlow
              cwd={store.state.cwd}
              project={store.state.project}
              branch={store.state.branch}
              files={diffData.files}
              suggestedMessage={shipSuggested}
              onVerify={controller.runShipVerify}
              onCommit={controller.runShipCommit}
              onReview={controller.openDiffViewer}
              onClose={closeOverlay}
            />
          )}
          {overlay === "help" && <HelpOverlay onCancel={closeOverlay} />}
          {overlay === "failure-view" && (
            <FailureView
              failure={store.state.lastFailure}
              mission={store.state.missionState}
              lastMission={store.state.lastCompletedMission}
              messages={store.state.chatTranscript.filter((m) => !m.suppressed)}
              activityLog={store.state.activityLog}
              onClose={closeOverlay}
            />
          )}
          {overlay === "activity" && (
            <ActivityHistoryOverlay
              entries={store.state.activityLog}
              details={store.state.toolDetails}
              expandedIds={store.state.expandedActivityIds}
              onClose={closeOverlay}
            />
          )}
        </>
      ) : (
        <>
          {/* Approval UX (when needed) — registers as keyboard owner */}
          {store.state.approvalPrompt && (
            <ApprovalUX
              prompt={store.state.approvalPrompt}
              onDecision={handleApproval}
              onCancelMission={cancelActiveWork}
              expanded={store.state.toolDetails}
              onToggleDetails={store.actions.toggleToolDetails}
            />
          )}

          {/* The minimal shell — welcome/transcript, composer, status bar */}
          <LiTTShell
            messages={store.state.chatTranscript}
            activityLog={store.state.activityLog}
            holoState={store.state.holoState}
            isProcessing={store.state.isProcessing}
            busySince={store.state.busySince}
            missionState={store.state.missionState}
            lastFailure={store.state.lastFailure}
            gitModified={store.state.gitModified}
            gitUntracked={store.state.gitUntracked}
            toolProgress={store.state.toolProgress}
            toolDetails={store.state.toolDetails}
            expandedActivityIds={store.state.expandedActivityIds}
            executionTarget={store.state.executionTarget}
            canonicalMission={store.state.canonicalMission}
            workstream={store.state.workstream}
            composerValue={store.state.composerValue}
            attachments={store.state.attachments}
            onComposerChange={(v) => store.actions.setComposerValue(v)}
            onSubmit={handleComposerSubmit}
            onNavigateHistory={store.actions.navigateHistory}
            onOpenPalette={controller.openPalette}
            onClosePalette={closeOverlay}
            onOpenContext={controller.openContext}
            onOpenFailureView={controller.openFailureView}
            composerDisabled={disabled}
            composerScrolled={store.state.transcriptAnchor !== null}
            composerFocusEpoch={store.state.focusEpoch}
            composerQueuedCount={queuedCount}
            onComposerReturnToLive={() => {
              // Typing while scrolled: return to live AND restore the
              // caret exactly once (the allowed explicit focus moment).
              store.actions.setTranscriptAnchor(null);
              store.actions.bumpFocus();
            }}
            transcriptAnchor={store.state.transcriptAnchor}
            onTranscriptPageChange={store.actions.setTranscriptPage}
            onLiveViewportStart={store.actions.setTranscriptLiveStart}
            onTranscriptRowTotalChange={store.actions.setTranscriptRowTotal}
            onTranscriptAnchorChange={store.actions.setTranscriptAnchor}
            project={store.state.project}
            branch={store.state.branch}
            localRuntime={store.state.localRuntime}
            brain={brain}
            activeModel={store.state.activeModel}
            activeProvider={store.state.activeProvider}
            providerName={statusProvider}
            locus={statusLocus}
            contextWindow={statusContextWindow}
            stream={store.state.streamMetrics}
            mode={store.state.mode}
            approvalPrompt={store.state.approvalPrompt}
            onApprovalDecision={handleApproval}
            approvalSince={store.state.approvalSince}
            approvalAccumMs={store.state.approvalAccumMs}
            onApprovalCancelMission={cancelActiveWork}
            onApprovalToggleDetails={store.actions.toggleToolDetails}
            authEmail={authEmail}
          />
        </>
      )}
    </Box>
    </OverlayKeyboardProvider>
  );
}
