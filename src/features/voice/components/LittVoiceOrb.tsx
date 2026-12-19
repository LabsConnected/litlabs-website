"use client";

/**
 * LittVoiceOrb — React wrapper for Larry's <litt-voice-orb> element
 * (see litt-voice-orb-element.ts; the component itself is his,
 * integrated verbatim).
 *
 * The wrapper only does three things:
 *   1. Registers the element once (client-side).
 *   2. Feeds it REAL state: the session state the caller maps from
 *      VoiceSessionContext, and the speaking analyser from the Edge
 *      voice route (getSpeakingAnalyser) while LiTT is talking. No
 *      demo mode, no simulated levels — in "speaking" without an
 *      analyser (browser speechSynthesis) the orb shows its speaking
 *      state without live bands, which the element renders honestly
 *      at baseline energy.
 *   3. Mounts/unmounts with the panel: unmounting stops the element's
 *      frame loop (its disconnectedCallback), which is the battery
 *      pass — the orb only exists while a voice session is on screen.
 */

import { createElement, useEffect, useRef } from "react";
import {
  registerLittVoiceOrb,
  type LittVoiceOrbElement,
} from "@/features/voice/lib/litt-voice-orb-element";

export type LittOrbState = "idle" | "listening" | "thinking" | "speaking" | "muted";

interface LittVoiceOrbProps {
  state: LittOrbState;
  /** Live analyser for the speaking feed (Edge-route audio), if any. */
  analyser?: AnalyserNode | null;
  size?: number;
  className?: string;
}

export function LittVoiceOrb({ state, analyser = null, size = 180, className }: LittVoiceOrbProps) {
  const ref = useRef<LittVoiceOrbElement | null>(null);

  useEffect(() => {
    registerLittVoiceOrb();
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    try {
      el.setState(state);
    } catch {
      // Element not yet upgraded (registration lands in the effect
      // above on first mount); the state attribute below carries it.
    }
  }, [state]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    try {
      el.setAnalyser(analyser);
    } catch {
      // No analyser is a supported state (speechSynthesis speech).
    }
    return () => {
      try {
        el.setAnalyser(null);
      } catch { /* element already gone */ }
    };
  }, [analyser]);

  return createElement("litt-voice-orb", {
    ref,
    className,
    // The element observes its `state` attribute, so first paint is
    // correct even before the setState effect runs.
    state,
    style: { width: size, height: size, display: "inline-block" },
  });
}
