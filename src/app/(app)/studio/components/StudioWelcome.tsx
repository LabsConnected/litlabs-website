"use client";

/**
 * StudioWelcome — the first-run welcome (layout order §4, Larry
 * 2026-12-18; built 2026-12-19).
 *
 * Shown ONLY for a brand-new empty account: no active conversation
 * and no conversation history. Returning users NEVER see it — they
 * land back inside their project and conversation where they left
 * off (§2). Centered animated honeycomb orb, a greeting by the
 * user's preferred name, "What are we working on today?", Continue
 * Last Project when a last project exists, and compact quick
 * actions (Website / App / Video / Audio / Image / Just Chat — the
 * approved-redesign hero, piece 5, 2026-12-27) that ride the existing
 * first-mission paths and Create-destination tools — nothing here
 * invents a new flow.
 *
 * One-orb rule: while the welcome is mounted it claims the page's
 * single <litt-voice-orb> element (orb-element-claim), so the
 * composer's button orb stands down to its glyph disc.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useUser } from "@clerk/nextjs";
import { ArrowRight, Globe, LayoutGrid, MessagesSquare, Video, AudioLines, ImageIcon } from "lucide-react";
import { RootsWaveform } from "./VoiceOrbPanel";
import { setWelcomeOrbMounted } from "@/features/voice/lib/orb-element-claim";
import type { FirstMissionActionId } from "../lib/first-mission-launchpad";

interface RestoreContext {
  projectId: string;
  projectName: string;
  conversationId: string | null;
  workspaceTool: string | null;
}

export interface StudioWelcomeProps {
  onQuickAction: (action: FirstMissionActionId) => void;
  /** "Just Chat" — dismiss the welcome to the plain empty state. */
  onJustChat: () => void;
}

export default function StudioWelcome({ onQuickAction, onJustChat }: StudioWelcomeProps) {
  const { user } = useUser();
  const [restore, setRestore] = useState<RestoreContext | null>(null);

  // Claim the one orb element while the welcome is on screen.
  useEffect(() => {
    setWelcomeOrbMounted(true);
    return () => setWelcomeOrbMounted(false);
  }, []);

  // Continue Last Project reads the same validated restore context
  // the RestoreContextLine chip uses — shown only when a last
  // project actually exists.
  useEffect(() => {
    let cancelled = false;
    if (typeof fetch !== "function") return;
    Promise.resolve()
      .then(() => fetch("/api/project/resolve", { credentials: "same-origin" }))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.restore?.projectId) {
          setRestore(data.restore as RestoreContext);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const name = user?.firstName || user?.fullName || user?.username || null;

  const continueHref = (() => {
    if (!restore) return null;
    const params = new URLSearchParams({ project: restore.projectId });
    if (restore.conversationId) params.set("conversation", restore.conversationId);
    if (restore.workspaceTool) params.set("tool", restore.workspaceTool);
    return `/studio?${params.toString()}`;
  })();

  const quickActionClass =
    "flex min-h-11 items-center justify-center gap-2 rounded-2xl border px-4 py-2.5 text-[13px] font-bold transition active:scale-95 hover:bg-black/5";
  const quickActionStyle = {
    borderColor: "var(--studio-border-strong)",
    color: "var(--text-primary)",
    backgroundColor: "var(--studio-elevated)",
  } as const;

  return (
    <div
      className="flex min-h-full flex-col items-center justify-center px-4 py-10 text-center"
      data-testid="studio-welcome"
    >
      <div className="w-56 max-w-full"><RootsWaveform state="idle" /></div>
      <h1
        className="mt-5 text-[22px] font-black leading-tight"
        style={{ color: "var(--text-main, var(--text-primary))" }}
      >
        What do you want to create?
      </h1>
      <p className="mt-1 max-w-md text-[14px] leading-6" style={{ color: "var(--text-muted)" }}>
        {name ? `Hi, ${name}. ` : ""}Talk to LiTT naturally, then open the Board when you need a preview, image, file, or code.
      </p>

      {continueHref && restore && (
        <Link
          href={continueHref}
          data-testid="studio-welcome-continue-last"
          className="mt-6 flex max-w-full items-center gap-2 rounded-full px-4 py-2 text-[13px] font-bold transition active:scale-95"
          style={{ backgroundColor: "var(--litt-primary)", color: "#0B0F06" }}
        >
          <span className="truncate">
            Continue Last Project — {restore.projectName}
          </span>
          <ArrowRight size={15} className="shrink-0" aria-hidden />
        </Link>
      )}

      <div className="mt-6 grid w-full max-w-md grid-cols-2 gap-2" data-testid="studio-welcome-hero-chips">
        <button
          type="button"
          data-testid="studio-welcome-action-website"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={() => onQuickAction("start_website")}
        >
          <Globe size={15} aria-hidden /> Website
        </button>
        <button
          type="button"
          data-testid="studio-welcome-action-app"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={() => onQuickAction("start_app")}
        >
          <LayoutGrid size={15} aria-hidden /> App
        </button>
        <button
          type="button"
          data-testid="studio-welcome-action-video"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={() => onQuickAction("start_video")}
        >
          <Video size={15} aria-hidden /> Video
        </button>
        <button
          type="button"
          data-testid="studio-welcome-action-audio"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={() => onQuickAction("start_audio")}
        >
          <AudioLines size={15} aria-hidden /> Audio
        </button>
        <button
          type="button"
          data-testid="studio-welcome-action-image"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={() => onQuickAction("start_image")}
        >
          <ImageIcon size={15} aria-hidden /> Image
        </button>
        <button
          type="button"
          data-testid="studio-welcome-action-just-chat"
          className={quickActionClass}
          style={quickActionStyle}
          onClick={onJustChat}
        >
          <MessagesSquare size={15} aria-hidden /> Just Chat
        </button>
      </div>
    </div>
  );
}
