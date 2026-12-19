"use client";

/**
 * orb-surface-store — the ONE voice orb surface, shared page-wide.
 *
 * Why this exists (double-orb defect, Larry 2026-12-18, live on
 * 22c74aa5: two orb elements on screen at once — "there's double
 * somehow"): before this store, the orb's visibility lived in
 * useState flags local to each CommandComposer instance
 * (orbUiOpen / orbHidden), and the composer element tree is threaded
 * through several host surfaces (the hybrid shell's chat column, the
 * entry skeleton, the classic LiTTPanel, the mobile sheet). Nothing
 * page-wide enforced the rule "exactly one orb surface exists" — it
 * held only as long as exactly one composer instance was mounted
 * and its two sibling conditionals agreed. Two mounted instances, or
 * a remount under a different host while a session was live in the
 * shared VoiceSessionContext, could put the full panel and the
 * floating mini orb on screen together, in different session states
 * and colors.
 *
 * The rule now lives here, in one module singleton:
 *   - The surface is a single value: "closed" | "panel" | "mini".
 *     Panel and mini can never coexist — one value, one surface.
 *   - RENDER OWNERSHIP: the first mounted composer claims the
 *     surface; only the owner renders VoiceOrbPanel / VoiceMiniOrb.
 *     A second composer instance renders no orb at all. When the
 *     owner unmounts, the next mounted composer claims it, so the
 *     orb follows the live chat surface instead of duplicating.
 *   - Visibility survives composer remounts (project switch, host
 *     swap): the store outlives any one instance, matching the
 *     session, which also lives in a shared context.
 */

import { useEffect, useId, useSyncExternalStore } from "react";

export type OrbSurface = "closed" | "panel" | "mini";

interface OrbSurfaceSnapshot {
  surface: OrbSurface;
  ownerId: string | null;
}

let current: OrbSurfaceSnapshot = { surface: "closed", ownerId: null };
const listeners = new Set<() => void>();

function emit(next: OrbSurfaceSnapshot) {
  current = next;
  listeners.forEach((listener) => listener());
}

export function subscribeOrbSurface(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOrbSurfaceSnapshot(): OrbSurfaceSnapshot {
  return current;
}

export function setOrbSurface(surface: OrbSurface): void {
  if (current.surface === surface) return;
  emit({ ...current, surface });
}

/** First claimant wins; returns true when this id owns the surface. */
export function claimOrbSurface(id: string): boolean {
  if (current.ownerId === null) {
    emit({ ...current, ownerId: id });
    return true;
  }
  return current.ownerId === id;
}

export function releaseOrbSurface(id: string): void {
  if (current.ownerId === id) emit({ ...current, ownerId: null });
}

/** Test-only: restore the pristine closed, unowned state. */
export function resetOrbSurface(): void {
  current = { surface: "closed", ownerId: null };
  listeners.forEach((listener) => listener());
}

/**
 * useOrbSurface — subscribe to the shared surface and claim render
 * ownership for this composer instance. `isOwner` is true only for
 * the claiming instance; before any claim lands (first commit) no
 * instance renders the orb, so two surfaces can never paint at once.
 */
export function useOrbSurface(): {
  surface: OrbSurface;
  isOwner: boolean;
  setSurface: (surface: OrbSurface) => void;
} {
  const id = useId();
  useEffect(() => {
    claimOrbSurface(id);
    return () => releaseOrbSurface(id);
  }, [id]);
  const snapshot = useSyncExternalStore(
    subscribeOrbSurface,
    getOrbSurfaceSnapshot,
    getOrbSurfaceSnapshot,
  );
  return {
    surface: snapshot.surface,
    isOwner: snapshot.ownerId === id,
    setSurface: setOrbSurface,
  };
}
