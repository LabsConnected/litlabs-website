"use client";

/**
 * AdvancedWorkspaceCard — the layout choice's Settings home (Larry's
 * Board demotion, 2026-11-22; looks approval 2026-11-25; default
 * flipped by Larry's 2026-12-17 ruling).
 *
 * The hybrid Board — chat fixed on the left, every other surface a
 * movable panel on the Board beside it — is Studio's default layout
 * for everyone now. This card is where a user chooses Regular
 * instead (or chooses the Board again), with a short preview of
 * what each looks like. The toggle writes the same persisted layout
 * choice the Board Settings menu writes (useStudioLayoutMode), so
 * the choice holds across sessions and every surface agrees.
 */

import { LayoutGrid } from "lucide-react";
import { SettingsCard, ToggleRow } from "@/components/settings/SettingsPrimitives";
import { useTheme } from "@/context/ThemeContext";
import { useStudioLayoutMode } from "@/app/(app)/studio/stores/useStudioLayoutMode";

/** Miniature Regular layout: chat left, workspace centre, clear right. */
function RegularPreview() {
  const { tokens } = useTheme();
  return (
    <div
      className="flex h-20 gap-1 rounded-lg border p-1.5"
      style={{ borderColor: tokens.border, backgroundColor: `${tokens.text}06` }}
      aria-hidden
    >
      <div
        className="flex w-1/4 items-start rounded-md p-1 text-[8px] font-bold"
        style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
      >
        Chat
      </div>
      <div
        className="flex flex-1 items-start rounded-md p-1 text-[8px] font-bold"
        style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
      >
        Code · Preview
      </div>
      <div
        className="flex w-1/6 items-start rounded-md p-1 text-[8px] font-bold"
        style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
      >
        Pop-ups
      </div>
    </div>
  );
}

/** Miniature Board layout (the hybrid): chat fixed in the left
 *  column, the other surfaces as panels on the Board beside it. */
function BoardPreview() {
  const { tokens } = useTheme();
  return (
    <div
      className="flex h-20 gap-1 rounded-lg border p-1.5"
      style={{ borderColor: tokens.border, backgroundColor: `${tokens.text}06` }}
      aria-hidden
    >
      <div
        className="flex w-1/4 items-start rounded-md p-1 text-[8px] font-bold"
        style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
      >
        Chat
      </div>
      <div className="relative flex-1 rounded-md" style={{ backgroundColor: `${tokens.text}06` }}>
        <div
          className="absolute left-1 top-1 rounded-md p-1 text-[8px] font-bold"
          style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
        >
          Preview
        </div>
        <div
          className="absolute bottom-1 left-1 rounded-md p-1 text-[8px] font-bold"
          style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
        >
          Code
        </div>
        <div
          className="absolute bottom-1 right-1 rounded-md p-1 text-[8px] font-bold"
          style={{ backgroundColor: `${tokens.text}0D`, color: tokens.textMuted }}
        >
          Terminal
        </div>
      </div>
    </div>
  );
}

export function AdvancedWorkspaceCard() {
  const { layoutMode, setLayoutMode } = useStudioLayoutMode();
  const boardEnabled = layoutMode === "board";

  return (
    <SettingsCard
      title="Advanced workspace"
      description="The Board layout — chat fixed left, every other surface a movable panel beside it"
      icon={<LayoutGrid size={16} />}
    >
      <div className="space-y-3" data-testid="advanced-workspace-card">
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <p className="mb-1 text-[10px] font-black uppercase tracking-[0.14em] text-zinc-500">
              Regular — the classic layout
            </p>
            <RegularPreview />
          </div>
          <div>
            <p className="mb-1 text-[10px] font-black uppercase tracking-[0.14em] text-zinc-500">
              Board — the advanced workspace
            </p>
            <BoardPreview />
          </div>
        </div>
        <p className="text-[11px] leading-5 text-zinc-600">
          Regular keeps chat beside your work, with tools opening as pop-ups when you
          ask for them. The Board keeps chat fixed on the left and spreads every other
          surface out as its own panel beside it, ready to drag, resize, and arrange
          however you like. Your projects, chats, and files are the same in both —
          only the arrangement changes.
        </p>
        <ToggleRow
          title="Use the Board layout"
          description={
            boardEnabled
              ? "On — Studio opens in the Board layout. This is the default."
              : "Off — Studio opens in the Regular layout."
          }
          checked={boardEnabled}
          onChange={(on) => setLayoutMode(on ? "board" : "classic")}
        />
      </div>
    </SettingsCard>
  );
}
