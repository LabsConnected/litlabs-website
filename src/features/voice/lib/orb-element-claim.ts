"use client";

/**
 * orb-element-claim — keeps Larry's one-orb rule true page-wide:
 * exactly ONE <litt-voice-orb> element may exist at a time.
 *
 * The orb-surface store arbitrates between composer instances and
 * the panel/mini surfaces. The Studio welcome screen (layout order
 * §4) is not a composer, but it renders the honeycomb orb as its
 * centerpiece — while it is on screen, the composer's button orb
 * must stand down to its glyph disc, or the page would carry two
 * orb elements. This module is that single shared flag: the
 * welcome claims the element on mount and releases it on unmount.
 */

import { useSyncExternalStore } from "react";

let welcomeOrbMounted = false;
const listeners = new Set<() => void>();

export function setWelcomeOrbMounted(mounted: boolean): void {
  if (welcomeOrbMounted === mounted) return;
  welcomeOrbMounted = mounted;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return welcomeOrbMounted;
}

export function useWelcomeOrbMounted(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
