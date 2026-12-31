"use client";

import { usePathname } from "next/navigation";
import AnimatedBackground from "@/components/AnimatedBackground";

// Pages where the animated wallpaper would actively break a dense, interactive
// surface (terminal emulator, in-browser code editor). Everything else shows it.
// /studio added 2026-12-27 (approved-redesign piece 8, "no wallpapers — clean
// default background everywhere in Studio"): Studio is exactly this kind of
// dense, interactive surface (chat, terminal, code editor, Board) — it just
// happened to be covered by its own opaque --studio-surface panels most of
// the time rather than ever being explicitly excluded, so the wallpaper
// still rendered behind empty states, gaps, and a slept-mid-gradient first
// paint depending on the user's global Appearance background-effects choice.
const HIDE_BACKGROUND_PATHS = ["/admin/terminal", "/studio"];

export default function AnimatedBackgroundWrapper() {
  const pathname = usePathname();

  if (!pathname) return null;
  if (
    HIDE_BACKGROUND_PATHS.some(
      (p) => pathname === p || pathname.startsWith(`${p}/`),
    )
  ) {
    return null;
  }

  return <AnimatedBackground />;
}
