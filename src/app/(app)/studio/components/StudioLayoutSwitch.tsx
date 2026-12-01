"use client";

/**
 * StudioLayoutSwitch — the discoverable workspace layout selector.
 *
 * Larry's ruling (2026-11-26, reaffirmed 2026-12-01 when he asked
 * "where did board go" and ordered it fixed): the Regular/Board choice
 * lives IN the workspace, not only in Settings. This supersedes the
 * 2026-11-22 Board demotion that removed the header switch and left
 * the choice Settings-only (PR #1124's presentation).
 *
 * Regular (classic) stays the default and Board stays opt-in — this
 * control changes nothing about the default; it only makes the choice
 * visible where the work happens. It writes through the exact same
 * path as the Settings toggle and the Board Settings menu
 * (useStudioLayoutMode → useBoardSettingsStore), so the choice
 * persists across sessions and every surface stays in sync.
 */

import { useStudioLayoutMode } from "../stores/useStudioLayoutMode";
import type { StudioLayoutMode } from "../stores/useBoardSettingsStore";

const OPTIONS: { value: StudioLayoutMode; label: string; testId: string }[] = [
  { value: "classic", label: "Regular", testId: "studio-layout-mode-classic" },
  { value: "board", label: "Board", testId: "studio-layout-mode-board" },
];

export default function StudioLayoutSwitch() {
  const { layoutMode, setLayoutMode } = useStudioLayoutMode();

  return (
    <div
      className="flex shrink-0 items-center gap-0.5 rounded-lg border p-0.5"
      style={{ borderColor: "var(--studio-border)" }}
      role="group"
      aria-label="Workspace layout"
      data-testid="studio-layout-switch"
    >
      {OPTIONS.map((option) => {
        const active = layoutMode === option.value;
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => setLayoutMode(option.value)}
            className="flex min-h-9 shrink-0 items-center rounded-md px-2 py-1 text-[11px] font-bold transition-all hover:bg-black/5 active:scale-95 lg:min-h-8"
            style={{
              color: active ? "var(--color-accent)" : "var(--text-secondary)",
              backgroundColor: active
                ? "color-mix(in srgb, var(--color-accent) 8%, transparent)"
                : "transparent",
            }}
            aria-pressed={active}
            title={
              option.value === "board"
                ? "Switch to the Board layout"
                : "Switch to the Regular layout"
            }
            data-testid={option.testId}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
