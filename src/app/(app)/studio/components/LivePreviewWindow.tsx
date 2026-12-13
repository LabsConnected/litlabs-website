"use client";

/**
 * LivePreviewWindow — mobile-first live preview directly above the
 * LiTT Studio chat (Larry spec, 2026-12-12, Manus reference).
 *
 * One shared preview instance: the SAME child element (the real
 * StudioPreviewPanel runtime) stays mounted across embedded / PiP /
 * fullscreen / collapsed — mode changes only restyle the container,
 * so the iframe never reloads and scroll/interaction state survives.
 * Collapsing hides the frame with display:none; it does not unmount
 * it and never interrupts a build.
 *
 * Embedded is the default: a live card above the composer, height
 * capped in dvh so the mobile keyboard shrinks it instead of
 * pushing the composer off screen. PiP detaches into Larry's small
 * floating window (208x152 default, his 2026-12-11 ruling) that the
 * user can move by its grip and resize by its corner. Fullscreen
 * takes the whole viewport. Dark theme, green accent, no second
 * header: window controls float over the panel's own toolbar row.
 */

import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ChevronDown, GripHorizontal, Maximize2, Minimize2, PictureInPicture2, X } from "lucide-react";

export type LivePreviewMode = "embedded" | "pip" | "fullscreen" | "collapsed";

const PIP_DEFAULT = { width: 176, height: 128 };
const PIP_MIN = { width: 128, height: 96 };

export default function LivePreviewWindow({
  children,
  onClose,
  title = "Live site",
  compact = false,
}: {
  children: ReactNode;
  onClose: () => void;
  title?: string;
  /** Side-by-side with the work PiP: shorter, shares the row, never full-width stacking. */
  compact?: boolean;
}) {
  const [mode, setMode] = useState<LivePreviewMode>("embedded");
  const [pipSize, setPipSize] = useState(PIP_DEFAULT);
  const [pipPos, setPipPos] = useState<{ left: number; top: number } | null>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const clampPos = useCallback((left: number, top: number, width: number, height: number) => {
    const maxLeft = Math.max(0, window.innerWidth - width);
    const maxTop = Math.max(0, window.innerHeight - height);
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop),
    };
  }, []);

  const enterPip = useCallback(() => {
    setPipPos((prev) => {
      if (prev) return prev;
      const rect = rootRef.current?.getBoundingClientRect();
      const left = rect ? rect.right - PIP_DEFAULT.width : window.innerWidth - PIP_DEFAULT.width - 10;
      const top = rect ? rect.top : window.innerHeight - PIP_DEFAULT.height - 160;
      return clampPos(left, top, PIP_DEFAULT.width, PIP_DEFAULT.height);
    });
    setMode("pip");
  }, [clampPos]);

  const onGripDown = (e: ReactPointerEvent) => {
    if (mode !== "pip" || !pipPos) return;
    dragRef.current = { dx: e.clientX - pipPos.left, dy: e.clientY - pipPos.top };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onGripMove = (e: ReactPointerEvent) => {
    if (!dragRef.current) return;
    setPipPos(clampPos(e.clientX - dragRef.current.dx, e.clientY - dragRef.current.dy, pipSize.width, pipSize.height));
  };
  const onResizeDown = (e: ReactPointerEvent) => {
    e.stopPropagation();
    resizeRef.current = { x: e.clientX, y: e.clientY, w: pipSize.width, h: pipSize.height };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e: ReactPointerEvent) => {
    if (!resizeRef.current) return;
    const width = Math.min(window.innerWidth - 16, Math.max(PIP_MIN.width, resizeRef.current.w + (e.clientX - resizeRef.current.x)));
    const height = Math.min(window.innerHeight - 16, Math.max(PIP_MIN.height, resizeRef.current.h + (e.clientY - resizeRef.current.y)));
    setPipSize({ width, height });
    setPipPos((prev) => (prev ? clampPos(prev.left, prev.top, width, height) : prev));
  };

  const controlBtn = compact
    ? "grid h-6 w-6 shrink-0 place-items-center rounded-md transition hover:bg-white/10"
    : "grid h-7 w-7 shrink-0 place-items-center rounded-lg transition hover:bg-white/10";
  const iconSize = compact ? 12 : 14;
  const controlStyle = {
    color: "var(--text-main)",
    backgroundColor: "color-mix(in srgb, var(--studio-elevated) 88%, transparent)",
    border: "1px solid var(--studio-border)",
  } as const;

  const controls = (
    <div className={`pointer-events-auto flex shrink-0 items-center ${compact ? "gap-0.5" : "gap-1"}`} data-testid="live-preview-controls" data-compact={compact || undefined}>
      {mode !== "pip" && (
        <button type="button" className={controlBtn} style={controlStyle} onClick={enterPip} aria-label="Detach preview into floating window" title="Floating window" data-testid="live-preview-pip">
          <PictureInPicture2 size={iconSize} className="pointer-events-none" />
        </button>
      )}
      {mode === "fullscreen" ? (
        <button type="button" className={controlBtn} style={controlStyle} onClick={() => setMode("embedded")} aria-label="Exit fullscreen preview" title="Exit fullscreen" data-testid="live-preview-exit-fullscreen">
          <Minimize2 size={iconSize} className="pointer-events-none" />
        </button>
      ) : (
        <button type="button" className={controlBtn} style={controlStyle} onClick={() => setMode("fullscreen")} aria-label="Expand preview fullscreen" title="Fullscreen" data-testid="live-preview-fullscreen">
          <Maximize2 size={iconSize} className="pointer-events-none" />
        </button>
      )}
      {mode !== "collapsed" && (
        <button type="button" className={controlBtn} style={controlStyle} onClick={() => setMode("collapsed")} aria-label="Collapse preview" title="Collapse" data-testid="live-preview-collapse">
          <ChevronDown size={iconSize} className="pointer-events-none" />
        </button>
      )}
      <button type="button" className={controlBtn} style={controlStyle} onClick={onClose} aria-label="Close live preview" title="Close" data-testid="live-preview-close">
        <X size={iconSize} className="pointer-events-none" />
      </button>
    </div>
  );

  const containerClass =
    mode === "collapsed"
      ? "pointer-events-auto flex min-w-0 flex-1 shrink flex-col overflow-hidden rounded-2xl border"
      : mode === "fullscreen"
      ? "pointer-events-auto fixed inset-0 z-[10040] flex flex-col"
      : mode === "pip"
        ? "pointer-events-auto fixed z-[10035] flex flex-col overflow-hidden rounded-2xl border shadow-2xl"
        : "pointer-events-auto flex min-w-0 flex-1 shrink flex-col overflow-hidden rounded-2xl border shadow-2xl";
  const containerStyle =
    mode === "collapsed"
      ? { backgroundColor: "var(--studio-elevated)", borderColor: "var(--color-accent)", height: 44 }
      : mode === "fullscreen"
      ? { backgroundColor: "var(--studio-elevated)" }
      : mode === "pip"
        ? {
            backgroundColor: "var(--studio-elevated)",
            borderColor: "var(--color-accent)",
            width: pipSize.width,
            height: pipSize.height,
            left: pipPos?.left ?? undefined,
            top: pipPos?.top ?? undefined,
            boxShadow: "0 14px 36px rgba(0,0,0,0.48)",
          }
        : {
            backgroundColor: "var(--studio-elevated)",
            borderColor: "var(--color-accent)",
            height: compact ? "min(148px, 22dvh)" : "min(180px, 26dvh)",
            boxShadow: "0 14px 36px rgba(0,0,0,0.48)",
          };

  return (
    <div
      ref={rootRef}
      className={containerClass}
      style={containerStyle}
      data-testid="live-preview-window"
      data-mode={mode}
      role="region"
      aria-label="Live site preview"
    >
      {mode === "collapsed" && (
        <div className="flex shrink-0 items-center gap-2 px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-[11px] font-black uppercase tracking-[0.08em]" style={{ color: "var(--text-main)" }}>
            {title}
          </span>
          <button
            type="button"
            className="rounded-lg px-2.5 py-1.5 text-[11px] font-black"
            style={{ backgroundColor: "var(--color-accent)", color: "var(--on-accent, #fff)" }}
            onClick={() => setMode("embedded")}
            data-testid="live-preview-expand"
          >
            Show live site
          </button>
          {controls}
        </div>
      )}
      {mode === "embedded" && (
        <div className={`flex shrink-0 items-center border-b ${compact ? "gap-1 px-2 py-0.5" : "gap-2 px-2.5 py-1"}`} style={{ borderColor: "var(--studio-border)" }} data-testid="live-preview-header" data-compact={compact || undefined}>
          <span className={`min-w-0 flex-1 truncate font-black uppercase ${compact ? "text-[10px] tracking-[0.04em]" : "text-[11px] tracking-[0.08em]"}`} style={{ color: "var(--text-main)" }} title={title}>{title}</span>
          {controls}
        </div>
      )}
      <div className="relative min-h-0 flex-1" style={mode === "collapsed" ? { display: "none" } : undefined}>
        <div className="absolute inset-0 [&_[data-testid=preview-toolbar]]:hidden">{children}</div>
        {mode !== "embedded" && (
        <div className="pointer-events-none absolute right-1.5 top-1.5 z-10 flex items-center gap-1">
          {mode === "pip" && (
            <button
              type="button"
              className={`${controlBtn} pointer-events-auto cursor-grab touch-none active:cursor-grabbing`}
              style={controlStyle}
              onPointerDown={onGripDown}
              onPointerMove={onGripMove}
              onPointerUp={() => { dragRef.current = null; }}
              aria-label="Move floating preview"
              title="Move"
              data-testid="live-preview-grip"
            >
              <GripHorizontal size={iconSize} className="pointer-events-none" />
            </button>
          )}
          {controls}
        </div>
        )}
        {mode === "pip" && (
          <button
            type="button"
            className="absolute bottom-0 right-0 z-10 h-6 w-6 cursor-nwse-resize touch-none rounded-tl-lg"
            style={{ backgroundColor: "color-mix(in srgb, var(--color-accent) 35%, transparent)" }}
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={() => { resizeRef.current = null; }}
            aria-label="Resize floating preview"
            title="Resize"
            data-testid="live-preview-resize"
          />
        )}
      </div>
    </div>
  );
}
