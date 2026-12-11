"use client";

/**
 * PopupAreaControls — the chrome of the Regular layout's right-side
 * pop-up area (Larry's design rulings, 2026-11-25).
 *
 * The pieces, all living ON the area itself (never in Settings):
 *
 *   - AutoPopupsSwitch: the area's own "Auto pop-ups" ON/OFF switch.
 *     One switch, one store — every surface that carries it (the
 *     area chrome, the mobile work peek, the mobile Tools sheet)
 *     renders this same component.
 *   - PopupAreaChrome: the bar across the top of the open area,
 *     carrying the switch and the one-click Hide control.
 *   - PopupAreaRestoreTab: the slim right-edge tab that is the
 *     area's only footprint while hidden — one click brings the
 *     area (and whatever surface was open in it) back.
 *   - PopupAreaEdgeTab: the slim right-edge tab shown while the area
 *     is visible but EMPTY (nothing has popped into it yet). Before
 *     this tab existed, an empty area rendered nothing at all — the
 *     area and its Auto pop-ups switch simply did not exist in the
 *     DOM until a surface opened, which is why the switch could
 *     never be found in the live Studio (2026-12-05 proof). The tab
 *     is the area's idle footprint; clicking it opens the area's own
 *     chrome (the same switch + Hide) in a small overlay card.
 *
 * State lives in usePopupAreaStore; these components are pure
 * presentations of it.
 */

import { useState } from "react";
import { EyeOff, Sparkles } from "lucide-react";
import { usePopupAreaStore } from "../stores/usePopupAreaStore";

export function AutoPopupsSwitch({ labelId = "popup-area-auto-label" }: { labelId?: string }) {
  const autoPopups = usePopupAreaStore((s) => s.autoPopups);
  const setAutoPopups = usePopupAreaStore((s) => s.setAutoPopups);

  return (
    <>
      <span
        className="text-[10px] font-bold"
        style={{ color: "var(--text-muted)" }}
        id={labelId}
      >
        Auto pop-ups
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={autoPopups}
        aria-labelledby={labelId}
        data-testid="popup-area-auto-switch"
        onClick={() => setAutoPopups(!autoPopups)}
        className="relative h-5 w-9 shrink-0 rounded-full transition-colors"
        style={{
          backgroundColor: autoPopups ? "var(--color-accent)" : "rgba(0,0,0,0.25)",
          // Inline size beats the global button min-size rule that
          // inflated this switch into a circle on mobile.
          width: 36,
          height: 20,
          minWidth: 36,
          minHeight: 20,
          padding: 0,
        }}
        title={
          autoPopups
            ? "Auto pop-ups on — LiTT can open pop-ups here as it works"
            : "Auto pop-ups off — nothing opens here unless you open it"
        }
      >
        <span
          className="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
          style={{ left: autoPopups ? 18 : 2 }}
          aria-hidden
        />
      </button>
    </>
  );
}

export function PopupAreaChrome() {
  const setAreaVisible = usePopupAreaStore((s) => s.setAreaVisible);

  return (
    <div
      className="flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5"
      style={{
        borderColor: "var(--studio-border)",
        backgroundColor: "var(--studio-surface)",
      }}
      data-testid="popup-area-chrome"
    >
      <span
        className="text-[10px] font-black uppercase tracking-[0.14em]"
        style={{ color: "var(--text-secondary)" }}
      >
        Pop-ups
      </span>
      <div className="flex-1" />
      <AutoPopupsSwitch />
      <button
        type="button"
        onClick={() => setAreaVisible(false)}
        className="grid h-6 w-6 place-items-center rounded-md transition hover:bg-black/5"
        style={{ color: "var(--text-muted)" }}
        aria-label="Hide pop-up area"
        title="Hide the pop-up area"
        data-testid="popup-area-hide"
      >
        <EyeOff size={13} className="pointer-events-none" />
      </button>
    </div>
  );
}

export function PopupAreaRestoreTab() {
  const setAreaVisible = usePopupAreaStore((s) => s.setAreaVisible);

  return (
    <button
      type="button"
      onClick={() => setAreaVisible(true)}
      className="flex w-9 shrink-0 flex-col items-center gap-2 border-l py-3 transition-colors hover:bg-black/5"
      style={{
        borderColor: "var(--studio-border)",
        backgroundColor: "var(--studio-surface)",
        color: "var(--text-secondary)",
      }}
      aria-label="Show pop-up area"
      title="Show the pop-up area"
      data-testid="popup-area-restore-tab"
    >
      <Sparkles size={15} className="pointer-events-none" />
      <span
        className="text-[10px] font-black uppercase tracking-[0.18em]"
        style={{ writingMode: "vertical-rl" }}
      >
        Pop-ups
      </span>
    </button>
  );
}

export function PopupAreaEdgeTab() {
  const [open, setOpen] = useState(false);

  return (
    <div className="relative flex shrink-0" data-testid="popup-area-edge">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-9 shrink-0 flex-col items-center gap-2 border-l py-3 transition-colors hover:bg-black/5"
        style={{
          borderColor: "var(--studio-border)",
          backgroundColor: "var(--studio-surface)",
          color: "var(--text-secondary)",
        }}
        aria-label="Pop-up area controls"
        aria-expanded={open}
        title="Pop-up area — Auto pop-ups and Hide live here"
        data-testid="popup-area-edge-tab"
      >
        <Sparkles size={15} className="pointer-events-none" />
        <span
          className="text-[10px] font-black uppercase tracking-[0.18em]"
          style={{ writingMode: "vertical-rl" }}
        >
          Pop-ups
        </span>
      </button>
      {open && (
        <div
          className="absolute right-full top-2 z-50 mr-1 w-[248px] overflow-hidden rounded-xl border shadow-xl"
          style={{
            backgroundColor: "var(--studio-surface)",
            borderColor: "var(--studio-border-strong)",
          }}
          data-testid="popup-area-edge-chrome"
        >
          <PopupAreaChrome />
        </div>
      )}
    </div>
  );
}
