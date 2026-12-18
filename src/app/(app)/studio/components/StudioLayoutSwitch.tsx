"use client";

/**
 * StudioLayoutSwitch — RETIRED (Larry, 2026-12-18).
 *
 * This was the header's Regular/Board switcher. Larry's ruling —
 * "this needs to be gone since we choose our default now" —
 * removes the choice entirely: the hybrid Board is the only Studio
 * layout, and the header no longer renders this component. It
 * renders nothing and has no callers.
 *
 * The file itself remains only because the connector snapshot
 * route used to land this change cannot delete files; delete it
 * on the next credentialed-checkout pass.
 */

export default function StudioLayoutSwitch() {
  return null;
}
