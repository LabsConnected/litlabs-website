"use client";

/**
 * VoiceSettingsPanel — the ONE voice settings surface (Larry,
 * 2026-12-18, approved architecture).
 *
 * Settings → Voice is the single source of truth for: the voice
 * preset (with tap-to-hear previews), spoken replies, auto-send, and
 * microphone permission. This module holds the shared pieces so the
 * Studio composer sheet, the chat header's "Voice Settings" entry
 * (which opens the same sheet), and the Settings page card all run
 * the same controls over the same stored preferences — there is no
 * second panel with its own state anywhere.
 *
 * Selections persist through persistVoicePresetSelection /
 * voice-prefs (the localStorage keys VoiceSessionContext reads), and
 * every surface re-reads on VOICE_PRESET_CHANGED_EVENT.
 */

import { useEffect, useState } from "react";
import { Check, Mic, Square } from "lucide-react";
import {
  VOICE_PRESETS,
  isBrowserVoiceOutputSupported,
  voicePresetById,
  SPOKEN_REPLIES_UNSUPPORTED_NOTE,
  type VoicePreset,
  type VoicePresetId,
} from "@/features/voice/lib/browser-voice";

// ---------------------------------------------------------------------------
// Preset grid — two columns of three (Larry's ruling, 2026-12-18):
// LEFT three professional women's voices, RIGHT three professional
// men's voices. LiTT's default is the top men's voice (Andrew).
// ---------------------------------------------------------------------------

export function VoicePresetGrid({
  voicePreset,
  onSelectVoicePreset,
}: {
  voicePreset: VoicePresetId;
  onSelectVoicePreset: (presetId: VoicePresetId) => void;
}) {
  const women = VOICE_PRESETS.filter((p) => p.gender === "woman");
  const men = VOICE_PRESETS.filter((p) => p.gender === "man");
  const tile = (preset: VoicePreset) => {
    const selected = voicePreset === preset.id;
    return (
      <button
        key={preset.id}
        type="button"
        aria-pressed={selected}
        data-testid="voice-preset-option"
        data-preset={preset.id}
        title={`${preset.label} (${preset.locale})`}
        onClick={() => onSelectVoicePreset(preset.id)}
        className="flex min-h-11 flex-col items-start justify-center gap-0.5 rounded-xl border px-2.5 py-2 text-left transition"
        style={{
          borderColor: selected ? "#177a36" : "var(--studio-border-strong, rgba(127,127,127,0.45))",
          backgroundColor: selected ? "rgba(23,122,54,0.12)" : "transparent",
          color: "var(--text-primary, inherit)",
        }}
      >
        <span className="block w-full min-w-0 truncate text-[12px] font-black leading-tight">{preset.label}</span>
        <span className="block whitespace-nowrap text-[10px] font-semibold leading-tight" style={{ color: "var(--text-muted, #8b8b93)" }}>
          {preset.locale}
        </span>
        {selected ? (
          <span className="flex items-center gap-0.5 text-[9px] font-black uppercase leading-tight" style={{ color: "#177a36" }}>
            <Check size={13} aria-hidden="true" />
            Selected
          </span>
        ) : null}
      </button>
    );
  };
  const column = (label: string, presets: VoicePreset[]) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="px-0.5 text-[9px] font-black uppercase tracking-[0.14em]" style={{ color: "var(--text-muted, #8b8b93)" }}>
        {label}
      </div>
      {presets.map(tile)}
    </div>
  );
  return (
    <div className="grid grid-cols-2 gap-2" data-testid="voice-preset-grid">
      {column("Women", women)}
      {column("Men", men)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Microphone permission — real state from the Permissions API, and a
// real check (a one-shot getUserMedia request whose tracks are
// stopped immediately). Plain words, no troubleshooting lecture.
// ---------------------------------------------------------------------------

type MicPermissionState = "granted" | "denied" | "prompt" | "unknown";

export function MicPermissionRow() {
  const [state, setState] = useState<MicPermissionState>("unknown");
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let status: PermissionStatus | null = null;
    let cancelled = false;
    const nav = typeof navigator !== "undefined" ? navigator : null;
    if (!nav?.permissions?.query) return;
    nav.permissions
      .query({ name: "microphone" as PermissionName })
      .then((s) => {
        if (cancelled) return;
        status = s;
        setState(s.state as MicPermissionState);
        s.onchange = () => setState(s.state as MicPermissionState);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (status) status.onchange = null;
    };
  }, []);

  const checkMicrophone = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setState("granted");
    } catch {
      setState("denied");
    } finally {
      setChecking(false);
    }
  };

  const label =
    state === "granted"
      ? "Allowed"
      : state === "denied"
        ? "Blocked"
        : state === "prompt"
          ? "Not asked yet"
          : "Check in your browser";

  return (
    <div
      className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-[12px] font-bold"
      style={{ color: "var(--text-primary, inherit)" }}
      data-testid="voice-mic-permission"
    >
      <span className="flex min-w-0 items-center gap-2">
        <Mic size={14} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          <span className="block">Microphone</span>
          <span className="block text-[10px] font-semibold leading-tight" style={{ color: "var(--text-muted, #8b8b93)" }}>
            {state === "denied"
              ? "Blocked — allow it in your browser's site settings for this site."
              : label}
          </span>
        </span>
      </span>
      {state !== "granted" && (
        <button
          type="button"
          onClick={() => void checkMicrophone()}
          disabled={checking}
          className="shrink-0 rounded-full border px-2.5 py-1.5 text-[10px] font-black transition hover:bg-black/5 disabled:opacity-50"
          style={{ borderColor: "var(--studio-border-strong, rgba(127,127,127,0.45))", color: "var(--text-primary, inherit)" }}
          data-testid="voice-mic-check"
        >
          {checking ? "Checking…" : "Check"}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The full panel body — used by the Studio composer sheet (opened by
// the speaker/orb door and by the header's Voice Settings entry).
// The Settings page card renders the same grid + permission row next
// to its own Settings-primitive toggles; both write the same store.
// ---------------------------------------------------------------------------

export interface VoiceSettingsPanelProps {
  ttsEnabled: boolean;
  onToggleTts: () => void;
  autoSendEnabled: boolean;
  onToggleAutoSend: () => void;
  voicePreset: VoicePresetId;
  onSelectVoicePreset: (presetId: VoicePresetId) => void;
  isSpeaking?: boolean;
  onStopSpeaking?: () => void;
  /** Composer-only live status row (feed state + Live Site switch). */
  statusRow?: {
    executionHint: string | null;
    liveSiteOn: boolean;
    onOpenLiveSite?: () => void;
  } | null;
}

export function VoiceSettingsPanel({
  ttsEnabled,
  onToggleTts,
  autoSendEnabled,
  onToggleAutoSend,
  voicePreset,
  onSelectVoicePreset,
  isSpeaking = false,
  onStopSpeaking,
  statusRow = null,
}: VoiceSettingsPanelProps) {
  const selectedPreset = voicePresetById(voicePreset);
  // In-app WebViews (Facebook / Instagram) have no speechSynthesis:
  // the spoken-reply controls cannot work there, so the panel shows a
  // plain grey note instead of dead controls (Larry, 2026-12-18).
  const outputSupported = isBrowserVoiceOutputSupported();

  const toggleRow = (
    label: string,
    enabled: boolean,
    onToggle: () => void,
    testId: string,
  ) => (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      data-testid={testId}
      onClick={onToggle}
      className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left text-[12px] font-bold transition hover:bg-black/5"
      style={{ color: "var(--text-primary, inherit)" }}
    >
      <span>{label}</span>
      <span className="flex shrink-0 items-center gap-1.5">
        <span className="text-[10px] font-black uppercase tracking-wide" style={{ color: enabled ? "#177a36" : "var(--text-muted, #8b8b93)" }}>
          {enabled ? "On" : "Off"}
        </span>
        <span
          aria-hidden="true"
          className="relative inline-block h-5 w-9 rounded-full transition"
          style={{ backgroundColor: enabled ? "#177a36" : "rgba(255,255,255,0.18)" }}
        >
          <span
            className="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
            style={{ left: enabled ? "18px" : "2px" }}
          />
        </span>
      </span>
    </button>
  );

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2" style={{ borderBottom: "1px solid var(--studio-border, rgba(127,127,127,0.25))" }}>
        <span className="text-[10px] font-black uppercase tracking-[0.18em]" style={{ color: "var(--text-secondary, #a1a1aa)" }}>
          Voice Settings
        </span>
        <span className="truncate text-[11px] font-black" style={{ color: "#177a36" }} data-testid="voice-preset-selected-label">
          {selectedPreset.label}
        </span>
      </div>
      <div className="space-y-1 p-2">
        {outputSupported ? (
          toggleRow("Read replies aloud", ttsEnabled, onToggleTts, "tts-read-replies-toggle")
        ) : (
          <div
            className="px-2.5 py-2 text-[11px] font-semibold leading-snug"
            style={{ color: "var(--text-muted, #8b8b93)" }}
            role="note"
            data-testid="tts-unsupported-note"
          >
            {SPOKEN_REPLIES_UNSUPPORTED_NOTE}
          </div>
        )}
        {toggleRow("Auto-send voice", autoSendEnabled, onToggleAutoSend, "tts-auto-send-toggle")}

        {isSpeaking && onStopSpeaking && (
          <button
            type="button"
            onClick={onStopSpeaking}
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] font-bold transition hover:bg-black/5"
            style={{ color: "#e3b341" }}
          >
            <Square size={12} className="pointer-events-none" />
            Stop speaking
          </button>
        )}

        {outputSupported && (
          <>
            <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border, rgba(127,127,127,0.25))" }} />
            <div className="px-2.5 pb-1 pt-1 text-[10px] font-black uppercase tracking-[0.14em]" style={{ color: "var(--text-secondary, #a1a1aa)" }}>
              LiTT voice — tap to hear
            </div>
            <VoicePresetGrid voicePreset={voicePreset} onSelectVoicePreset={onSelectVoicePreset} />
          </>
        )}

        <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border, rgba(127,127,127,0.25))" }} />
        <MicPermissionRow />

        {statusRow && (
          <>
            <div className="my-1 h-px" style={{ backgroundColor: "var(--studio-border, rgba(127,127,127,0.25))" }} />
            <div className="flex min-h-9 items-center gap-2 px-2.5 py-1 text-[11px] font-semibold" style={{ color: "var(--text-muted, #8b8b93)" }} data-testid="settings-status-row">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: statusRow.executionHint ? "#e3b341" : "#177a36" }} />
              <span className="min-w-0 flex-1 leading-snug" title={statusRow.executionHint ?? "Live status feed connected"}>
                {statusRow.executionHint ? "Live feed down — chat still works" : "Live feed connected"}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={statusRow.liveSiteOn}
                data-testid="settings-live-site-toggle"
                onClick={() => { statusRow.onOpenLiveSite?.(); }}
                className="shrink-0 rounded-full border px-2 py-1 text-[10px] font-black"
                style={{ borderColor: "var(--studio-border-strong, rgba(127,127,127,0.45))", color: statusRow.liveSiteOn ? "#177a36" : "var(--text-muted, #8b8b93)" }}
              >
                Live Site {statusRow.liveSiteOn ? "On" : "Off"}
              </button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
