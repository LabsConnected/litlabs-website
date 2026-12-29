"use client";

/**
 * StudioMenuSheet — the phone menu as a bottom sheet (Option B,
 * pro finish — Larry, 2026-12-18 22:05/22:10; layout order §1:
 * account controls live inside the menu, no duplicates).
 *
 * Replaces the hamburger drop-down panel in MobileStudioTopBar.
 * Settled design points:
 * - Phone bottom sheet, 8-point spacing rhythm, 28px rounded top
 *   corners, drag handle (swipe down to close), dimmed Studio behind.
 * - Account row first: 40px avatar, the user's name, a NEUTRAL
 *   OWNER badge (owners only — resolved from /api/owner/test-mode,
 *   the same source OwnerTestModeIndicator uses), settings gear.
 * - Muted "Go to" label, then nine uniform tiles (16px radius):
 *   Chat + the eight main-nav destinations. Purple primary appears ONLY on
 *   the current-place tile (Chat — this sheet opens over chat) and
 *   on the wide solid Open Board button.
 * - Jobs is NOT a tile (Larry, 2026-12-18: Jobs is its own Board
 *   window, "not in hamburger"). While a run is live, the Open
 *   Board button carries a small neutral "1 job running" badge —
 *   the execution store is the only client-side jobs signal, so
 *   the badge reports the live run rather than a fabricated count.
 */

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import { useUser } from "@clerk/nextjs";
import {
  MessagesSquare,
  Settings,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { useExecutionStore } from "../stores/useExecutionStore";
import type { MobileNavItem } from "./MobileStudioTopBar";

const PRIMARY = "var(--litt-primary, #7c3aed)";

export interface StudioMenuSheetProps {
  open: boolean;
  onClose: () => void;
  /** Main-nav destinations (Studio excluded — the sheet adds it). */
  navItems: MobileNavItem[];
  /** True while the chat surface is the visible one (Chat tile current). */
  chatCurrent?: boolean;
  /** Returns the chat panel to its Chat tab (the old panel's Chat entry). */
  onShowChat?: () => void;
  /** Pulls the Board sheet up (the old panel's Board entry). */
  onOpenBoard?: () => void;
}

interface TileSpec {
  key: string;
  label: string;
  icon: LucideIcon;
  href?: string;
  onSelect?: () => void;
  testId: string;
}

export default function StudioMenuSheet({
  open,
  onClose,
  navItems,
  chatCurrent = true,
  onShowChat,
  onOpenBoard,
}: StudioMenuSheetProps) {
  const { user } = useUser();
  const [isOwner, setIsOwner] = useState(false);
  const runActive = useExecutionStore((s) => s.isRunning);
  const dragStartY = useRef<number | null>(null);
  const [dragY, setDragY] = useState(0);

  // OWNER badge: same source as OwnerTestModeIndicator — the
  // endpoint answers { isOwner: true } for the owner and 403 for
  // everyone else, so the badge simply never appears for customers.
  useEffect(() => {
    if (!open || isOwner || typeof fetch !== "function") return;
    let cancelled = false;
    fetch("/api/owner/test-mode", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.isOwner) setIsOwner(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, isOwner]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const displayName =
    user?.firstName || user?.fullName || user?.username || "Account";
  const initial = displayName.trim().charAt(0).toUpperCase() || "L";

  const tiles: TileSpec[] = [
    {
      key: "chat",
      label: "Chat",
      icon: MessagesSquare,
      onSelect: onShowChat,
      testId: "studio-menu-tile-chat",
    },
    {
      key: "studio",
      label: "Studio",
      icon: Sparkles,
      href: "/studio",
      testId: "studio-menu-tile-studio",
    },
    ...navItems.map((item) => ({
      key: item.label,
      label: item.label,
      icon: item.icon ?? Sparkles,
      href: item.href,
      testId: `studio-menu-tile-${item.label.toLowerCase()}`,
    })),
  ];

  const sheet = (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="studio-menu-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-[10040] bg-black/60 backdrop-blur-[2px]"
            data-testid="studio-menu-sheet-backdrop"
            onClick={onClose}
            aria-hidden
          />
          <motion.div
            key="studio-menu-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Studio menu"
            data-testid="studio-menu-sheet"
            initial={{ y: "100%" }}
            animate={{ y: dragY }}
            exit={{ y: "100%" }}
            transition={{ type: "spring", damping: 30, stiffness: 300 }}
            className="fixed inset-x-0 bottom-0 z-[10041] mx-auto max-h-[88dvh] w-full max-w-[560px] overflow-y-auto rounded-t-[28px] border-x border-t px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-2"
            style={{
              backgroundColor: "var(--studio-elevated, var(--bg-elevated))",
              borderColor: "var(--studio-border)",
              color: "var(--text-primary)",
            }}
          >
            {/* Drag handle — swipe down closes. */}
            <div
              className="flex cursor-grab touch-none justify-center pb-2 pt-1"
              data-testid="studio-menu-sheet-handle"
              onPointerDown={(e) => {
                dragStartY.current = e.clientY;
                (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (dragStartY.current === null) return;
                setDragY(Math.max(0, e.clientY - dragStartY.current));
              }}
              onPointerUp={(e) => {
                const dy =
                  dragStartY.current === null
                    ? 0
                    : e.clientY - dragStartY.current;
                dragStartY.current = null;
                setDragY(0);
                if (dy > 72) onClose();
              }}
            >
              <span
                className="h-1 w-10 rounded-full"
                style={{ backgroundColor: "var(--studio-border)" }}
                aria-hidden
              />
            </div>

            {/* Account row. */}
            <div className="flex items-center gap-3 py-2">
              {user?.imageUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={user.imageUrl}
                  alt=""
                  className="h-10 w-10 shrink-0 rounded-full object-cover"
                />
              ) : (
                <span
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-full text-[15px] font-bold"
                  style={{
                    backgroundColor: "var(--bg-main)",
                    color: "var(--text-secondary)",
                  }}
                  aria-hidden
                >
                  {initial}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
                {displayName}
              </span>
              {isOwner && (
                <span
                  className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                  style={{
                    backgroundColor: "var(--bg-main)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--studio-border)",
                  }}
                  data-testid="studio-menu-owner-badge"
                >
                  Owner
                </span>
              )}
              <Link
                href="/settings"
                aria-label="Settings"
                data-testid="studio-menu-settings"
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full transition hover:bg-black/5"
                style={{ color: "var(--text-secondary)" }}
                onClick={onClose}
              >
                <Settings size={19} aria-hidden />
              </Link>
            </div>

            {/* Go to. */}
            <p
              className="pb-2 pt-4 text-[11px] font-bold uppercase tracking-[0.14em]"
              style={{ color: "var(--text-muted)" }}
            >
              Go to
            </p>
            <div className="grid grid-cols-3 gap-2">
              {tiles.map((tile) => {
                const Icon = tile.icon;
                const current = tile.key === "chat" && chatCurrent;
                const tileStyle = current
                  ? { backgroundColor: PRIMARY, color: "#ffffff", borderColor: "transparent" }
                  : {
                      backgroundColor: "var(--bg-main)",
                      color: "var(--text-primary)",
                      borderColor: "var(--studio-border)",
                    };
                const content = (
                  <>
                    <Icon size={21} aria-hidden />
                    <span className="text-[12px] font-semibold">{tile.label}</span>
                  </>
                );
                const className =
                  "flex min-h-[72px] flex-col items-center justify-center gap-2 rounded-2xl border px-2 py-3 transition active:scale-[0.97]";
                return tile.href ? (
                  <Link
                    key={tile.key}
                    href={tile.href}
                    data-testid={tile.testId}
                    className={className}
                    style={tileStyle}
                    onClick={onClose}
                  >
                    {content}
                  </Link>
                ) : (
                  <button
                    key={tile.key}
                    type="button"
                    data-testid={tile.testId}
                    className={className}
                    style={tileStyle}
                    onClick={() => {
                      tile.onSelect?.();
                      onClose();
                    }}
                  >
                    {content}
                  </button>
                );
              })}
            </div>

            {/* Open Board — solid purple primary, white text for light-mode contrast. */}
            {onOpenBoard && (
              <button
                type="button"
                data-testid="studio-menu-open-board"
                className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 text-[14px] font-bold transition active:scale-[0.99]"
                style={{ backgroundColor: PRIMARY, color: "#ffffff" }}
                onClick={() => {
                  onOpenBoard();
                  onClose();
                }}
              >
                Open Board
                {runActive && (
                  <span
                    className="rounded-full bg-black/15 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider"
                    data-testid="studio-menu-jobs-badge"
                  >
                    1 job running
                  </span>
                )}
              </button>
            )}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );

  if (typeof document === "undefined") return null;
  return createPortal(sheet, document.body);
}
