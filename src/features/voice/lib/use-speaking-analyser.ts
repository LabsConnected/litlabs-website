"use client";

/**
 * useSpeakingAnalyser — polls the shared edge-TTS analyser while
 * spoken output is playing, so an orb surface can react to LiTT's
 * actual voice level. Extracted from VoiceOrbPanel's polling loop
 * (2026-12-19) so the C+ composer button orb and the full panel
 * read the same live signal the same way.
 */

import { useEffect, useState } from "react";
import { getSpeakingAnalyser } from "./edge-voice-client";

export function useSpeakingAnalyser(active: boolean): AnalyserNode | null {
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

  useEffect(() => {
    if (!active) {
      setAnalyser(null);
      return;
    }
    let last: AnalyserNode | null = null;
    const id = window.setInterval(() => {
      const next = getSpeakingAnalyser();
      if (next !== last) {
        last = next;
        setAnalyser(next);
      }
    }, 300);
    return () => window.clearInterval(id);
  }, [active]);

  return analyser;
}
