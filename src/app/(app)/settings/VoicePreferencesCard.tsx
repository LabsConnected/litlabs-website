"use client";

import { useEffect, useState } from "react";
import { Volume2 } from "lucide-react";
import { SettingsCard, ToggleRow } from "@/components/settings/SettingsPrimitives";
import {
  readAutoSendEnabled,
  writeAutoSendEnabled,
  readTtsEnabled,
  writeTtsEnabled,
} from "@/features/voice/lib/voice-prefs";
import {
  persistVoicePresetSelection,
  storedVoicePreset,
  voicePresetById,
  VOICE_PRESET_CHANGED_EVENT,
  type VoicePresetId,
} from "@/features/voice/lib/browser-voice";
import { speakVoicePreset, stopEdgeVoice } from "@/features/voice/lib/edge-voice-client";
import { MicPermissionRow, VoicePresetGrid } from "@/features/voice/components/VoiceSettingsPanel";

/**
 * VoicePreferencesCard — Settings → Voice, the single source of truth
 * for voice (Larry, 2026-12-18, approved architecture).
 *
 * Every control here writes the real preference store the Studio
 * voice session reads: the toggles go through voice-prefs (the same
 * localStorage keys VoiceSessionContext parses), and the preset grid
 * is the shared VoicePresetGrid writing through
 * persistVoicePresetSelection — the exact path the Studio composer
 * sheet uses, preview included. A choice made here is the choice the
 * Studio session runs with, and it survives navigation and reloads.
 * The chat header's More → Voice Settings opens the same controls in
 * the Studio sheet; there is no second, disconnected copy of any of
 * this state.
 *
 * Controls that used to sit here with no consumer anywhere in the
 * codebase (barge-in, silence timeout, playback speed, spoken response
 * length) were removed rather than left as decoration — the session's
 * turn-taking and spoken-summary behaviour are automatic and
 * intentionally not user-tunable from this card.
 */
export function VoicePreferencesCard() {
  const [autoSend, setAutoSend] = useState<boolean>(() => readAutoSendEnabled());
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(() => readTtsEnabled());
  const [voicePreset, setVoicePreset] = useState<VoicePresetId>(() => storedVoicePreset().id);

  // Another surface (the Studio sheet) may change the preset while
  // this card is mounted — stay in sync with the one stored selection.
  useEffect(() => {
    const sync = () => setVoicePreset(storedVoicePreset().id);
    window.addEventListener(VOICE_PRESET_CHANGED_EVENT, sync);
    return () => window.removeEventListener(VOICE_PRESET_CHANGED_EVENT, sync);
  }, []);

  const chooseVoicePreset = (presetId: VoicePresetId) => {
    const preset = voicePresetById(presetId);
    setVoicePreset(preset.id);
    persistVoicePresetSelection(preset);
    stopEdgeVoice();
    window.speechSynthesis?.cancel();
    void speakVoicePreset(`Hi Larry, this is LiTT, ${preset.label} voice.`, preset.id).catch(() => {});
  };

  return (
    <SettingsCard title="Voice" description="Speech and playback" icon={<Volume2 size={16} />}>
      <div className="space-y-3">
        <ToggleRow
          title="Auto-send"
          description="Send message when you stop speaking"
          checked={autoSend}
          onChange={(v) => {
            setAutoSend(v);
            writeAutoSendEnabled(v);
          }}
        />
        <ToggleRow
          title="Spoken replies"
          description="LiTT reads its replies aloud in the Studio"
          checked={ttsEnabled}
          onChange={(v) => {
            setTtsEnabled(v);
            writeTtsEnabled(v);
          }}
        />
        <div>
          <p className="px-1 pb-1.5 text-[10px] font-black uppercase tracking-[0.14em] text-zinc-400">
            LiTT voice — tap to hear
          </p>
          <VoicePresetGrid voicePreset={voicePreset} onSelectVoicePreset={chooseVoicePreset} />
        </div>
        <MicPermissionRow />
        <p className="text-[10px] text-zinc-500">
          These preferences are shared with the Studio voice session — changing them here
          changes them there too.
        </p>
      </div>
    </SettingsCard>
  );
}
