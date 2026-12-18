"use client";

/**
 * AdvancedWorkspaceCard — RETIRED (Larry, 2026-12-18).
 *
 * This Settings card existed for one purpose: choosing between
 * the Regular and Board layouts. Larry's ruling — "this needs to
 * be gone since we choose our default now" — removes the choice
 * entirely: the hybrid Board is the only Studio layout, so
 * Settings no longer renders this card. It renders nothing and
 * has no callers.
 *
 * The file itself remains only because the connector snapshot
 * route used to land this change cannot delete files; delete it
 * on the next credentialed-checkout pass.
 */

export function AdvancedWorkspaceCard() {
  return null;
}
