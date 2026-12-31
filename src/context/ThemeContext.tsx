"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  ReactNode,
} from "react";
import type { BackgroundMode } from "@/components/AnimatedBackground";

// Skin presets
export type SkinPreset =
  | "cyberpunk"
  | "retro"
  | "ocean"
  | "sunset"
  | "matrix"
  | "pink"
  | "synthwave"
  | "volcanic"
  | "gold"
  | "arctic"
  | "emerald"
  | "midnight"
  | "neon"
  | "blood"
  | "cosmic"
  | "miami"
  | "honeycomb"
  | "signature"
  | "neon-grove";

// Layout style — controls visual structure, not just color
export type LayoutStyle =
  | "classic"
  | "glass"
  | "honeycomb"
  | "minimal"
  | "terminal"
  | "arcade";

// Theme mode
export type ThemeMode = "dark" | "light" | "system";

// Accent colors
export type AccentColor =
  | "lime"
  | "neon-green"
  | "hot-pink"
  | "electric-blue"
  | "cyber-yellow"
  | "matrix-green"
  | "sunset-orange"
  | "ocean-blue"
  | "purple-haze"
  | "signature-green"
  | "neon-grove";

// Theme structure
export interface Theme {
  mode: ThemeMode;
  skin: SkinPreset;
  accent: AccentColor;
  backgroundMode: BackgroundMode;
  layoutStyle: LayoutStyle;
  customColors?: {
    bgColor?: string;
    textColor?: string;
    linkColor?: string;
    headerColor?: string;
    borderColor?: string;
    accentColor?: string;
    boxBg?: string;
  };
}

// Skin color slots. `textMuted` is optional: most skins derive it from
// textColor (see mixMuted), but a skin whose design specifies an exact
// muted tone (Neon Grove, from the approved Projects mockup) carries it.
export interface SkinColors {
  bgColor: string;
  textColor: string;
  linkColor: string;
  headerColor: string;
  borderColor: string;
  accentColor: string;
  boxBg: string;
  textMuted?: string;
}

// Default dark skins
const darkSkins: Record<SkinPreset, SkinColors> = {
  cyberpunk: {
    bgColor: "#0c0c14",
    textColor: "#d4d4e8",
    linkColor: "#5eead4",
    headerColor: "#7dd3fc",
    borderColor: "#334155",
    accentColor: "#38bdf8",
    boxBg: "#131320",
  },
  retro: {
    bgColor: "#141414",
    textColor: "#e8e6e1",
    linkColor: "#f0ab3c",
    headerColor: "#ffb347",
    borderColor: "#3d3529",
    accentColor: "#f4a460",
    boxBg: "#1c1c1c",
  },
  ocean: {
    bgColor: "#081c2e",
    textColor: "#c8e6f5",
    linkColor: "#67e8f9",
    headerColor: "#a5f3fc",
    borderColor: "#164e63",
    accentColor: "#22d3ee",
    boxBg: "#0f2538",
  },
  sunset: {
    bgColor: "#1e1510",
    textColor: "#f5dcc8",
    linkColor: "#fb923c",
    headerColor: "#fdba74",
    borderColor: "#4a2c1a",
    accentColor: "#f97316",
    boxBg: "#2a1e15",
  },
  matrix: {
    bgColor: "#0f1016",
    textColor: "#d1d5db",
    linkColor: "#a78bfa",
    headerColor: "#c4b5fd",
    borderColor: "#312e81",
    accentColor: "#8b5cf6",
    boxBg: "#16172b",
  },
  pink: {
    bgColor: "#1a1418",
    textColor: "#f0d5e0",
    linkColor: "#f472b6",
    headerColor: "#fbcfe8",
    borderColor: "#4a2035",
    accentColor: "#ec4899",
    boxBg: "#241a20",
  },
  synthwave: {
    bgColor: "#150d1f",
    textColor: "#e8d5f0",
    linkColor: "#e879f9",
    headerColor: "#f0abfc",
    borderColor: "#4c1d6b",
    accentColor: "#d946ef",
    boxBg: "#1e122e",
  },
  volcanic: {
    bgColor: "#03050b",
    textColor: "#eef4ff",
    linkColor: "#69e7ff",
    headerColor: "#c7b8ff",
    borderColor: "#25305a",
    accentColor: "#a970ff",
    boxBg: "#0a0d18",
  },
  gold: {
    bgColor: "#131210",
    textColor: "#f0e8d8",
    linkColor: "#fbbf24",
    headerColor: "#fcd34d",
    borderColor: "#3d3520",
    accentColor: "#f59e0b",
    boxBg: "#1c1912",
  },
  arctic: {
    bgColor: "#0f1720",
    textColor: "#d0e8f5",
    linkColor: "#7dd3fc",
    headerColor: "#bae6fd",
    borderColor: "#1e3a5f",
    accentColor: "#38bdf8",
    boxBg: "#152030",
  },
  emerald: {
    bgColor: "#0c1512",
    textColor: "#d0f0e0",
    linkColor: "#6ee7b7",
    headerColor: "#a7f3d0",
    borderColor: "#164e3a",
    accentColor: "#34d399",
    boxBg: "#131e18",
  },
  midnight: {
    bgColor: "#080a12",
    textColor: "#c7cee8",
    linkColor: "#60a5fa",
    headerColor: "#93c5fd",
    borderColor: "#1e293b",
    accentColor: "#3b82f6",
    boxBg: "#0f1220",
  },
  neon: {
    bgColor: "#0a0a0a",
    textColor: "#e0e0e0",
    linkColor: "#22d3ee",
    headerColor: "#67e8f9",
    borderColor: "#1a1a1a",
    accentColor: "#06b6d4",
    boxBg: "#141414",
  },
  blood: {
    bgColor: "#1a0f0f",
    textColor: "#f0d5d5",
    linkColor: "#f87171",
    headerColor: "#fca5a5",
    borderColor: "#3f1a1a",
    accentColor: "#dc2626",
    boxBg: "#241515",
  },
  cosmic: {
    bgColor: "#0f0e1a",
    textColor: "#d8d4f0",
    linkColor: "#a78bfa",
    headerColor: "#c4b5fd",
    borderColor: "#2e2a4a",
    accentColor: "#7c3aed",
    boxBg: "#16152a",
  },
  miami: {
    bgColor: "#0f1a1e",
    textColor: "#d0f0f5",
    linkColor: "#2dd4bf",
    headerColor: "#5eead4",
    borderColor: "#164e5a",
    accentColor: "#14b8a6",
    boxBg: "#15252a",
  },
  honeycomb: {
    bgColor: "#0d0a05",
    textColor: "#f5e6c8",
    linkColor: "#fbbf24",
    headerColor: "#fcd34d",
    borderColor: "#3d3220",
    accentColor: "#f59e0b",
    boxBg: "#1a1510",
  },
  // LiTT Signature — DARK variant (owner decisions, 2026-11-14). This entry
  // used to be LIGHT-LOCKED: it carried the same light tokens as
  // lightSkins.signature so a mode flip could never repaint the approved
  // true-white / deep-green design (Larry's phone dark-mode incident, later
  // made the universal default by the 2026-11-13 all-light program). Larry
  // superseded the lock for his own choice: Dark must actually switch in
  // the Signature skin. The first authored dark variant used near-black
  // green-ink surfaces; Larry rejected those the same day ("the color with
  // black throws off the color of everything") and picked CHARCOAL —
  // neutral dark gray surfaces — from a visual comparison. Green survives
  // only as the voice: his Signature green accent (#2FBF5A) and the lifted
  // link green (#5AD67E). lightSkins.signature is untouched: Light remains
  // the original design, byte for byte, and stays the default.
  signature: {
    bgColor: "#15171B",
    textColor: "#F2F4F3",
    linkColor: "#5AD67E",
    headerColor: "#D7DBDE",
    borderColor: "#2E3238",
    accentColor: "#2FBF5A",
    boxBg: "#1F2228",
    textMuted: "#A8ADB5",
  },
  // Neon Grove — the approved Projects mockup palette (futuristic dark,
  // neon green), kept as a selectable pack (2026-11-13). Values
  // come from the Phase 1 audit's mockup mapping: bg #050D10, cards
  // #0C2020, text #F5FAF7, muted #A5B8B5, accent #00E85D, bright green
  // #39FF88. The mockup's border rgba(80,255,150,0.14) is stored as its
  // hex composite over the pack background (#102F23) so the codebase's
  // `${borderColor}55` alpha-suffix pattern stays valid. Sidebar
  // (#09151A) and elevated panels (#11282A) have no skin slot — those
  // mockup tones exist only in the design reference, not in code.
  "neon-grove": {
    bgColor: "#050D10",
    textColor: "#F5FAF7",
    linkColor: "#39FF88",
    headerColor: "#39FF88",
    borderColor: "#102F23",
    accentColor: "#00E85D",
    boxBg: "#0C2020",
    textMuted: "#A5B8B5",
  },
};

// Light mode variants — deep navy text for crisp daytime contrast
const lightSkins: Record<SkinPreset, SkinColors> = {
  cyberpunk: {
    bgColor: "#f5f5fa",
    textColor: "#1a1a2e",
    linkColor: "#0ea5e9",
    headerColor: "#0284c7",
    borderColor: "#d1d5db",
    accentColor: "#0ea5e9",
    boxBg: "#ffffff",
  },
  retro: {
    bgColor: "#faf9f6",
    textColor: "#1a1a2e",
    linkColor: "#d97706",
    headerColor: "#b45309",
    borderColor: "#e5e0d8",
    accentColor: "#f59e0b",
    boxBg: "#ffffff",
  },
  ocean: {
    bgColor: "#f0f9ff",
    textColor: "#1a1a2e",
    linkColor: "#0284c7",
    headerColor: "#0369a1",
    borderColor: "#bae6fd",
    accentColor: "#0ea5e9",
    boxBg: "#ffffff",
  },
  sunset: {
    bgColor: "#fffaf5",
    textColor: "#1a1a2e",
    linkColor: "#ea580c",
    headerColor: "#c2410c",
    borderColor: "#fed7aa",
    accentColor: "#f97316",
    boxBg: "#ffffff",
  },
  matrix: {
    bgColor: "#f8f8fc",
    textColor: "#1a1a2e",
    linkColor: "#6366f1",
    headerColor: "#4f46e5",
    borderColor: "#c7d2fe",
    accentColor: "#818cf8",
    boxBg: "#ffffff",
  },
  pink: {
    bgColor: "#fdf2f8",
    textColor: "#1a1a2e",
    linkColor: "#db2777",
    headerColor: "#be185d",
    borderColor: "#fbcfe8",
    accentColor: "#ec4899",
    boxBg: "#ffffff",
  },
  synthwave: {
    bgColor: "#faf5ff",
    textColor: "#1a1a2e",
    linkColor: "#a855f7",
    headerColor: "#7e22ce",
    borderColor: "#e9d5ff",
    accentColor: "#c084fc",
    boxBg: "#ffffff",
  },
  volcanic: {
    bgColor: "#fff5f5",
    textColor: "#1a1a2e",
    linkColor: "#dc2626",
    headerColor: "#b91c1c",
    borderColor: "#fecaca",
    accentColor: "#ef4444",
    boxBg: "#ffffff",
  },
  gold: {
    bgColor: "#fdfbf7",
    textColor: "#1a1a2e",
    linkColor: "#ca8a04",
    headerColor: "#a16207",
    borderColor: "#fde68a",
    accentColor: "#eab308",
    boxBg: "#ffffff",
  },
  arctic: {
    bgColor: "#f0f9ff",
    textColor: "#1a1a2e",
    linkColor: "#0284c7",
    headerColor: "#0369a1",
    borderColor: "#bae6fd",
    accentColor: "#38bdf8",
    boxBg: "#ffffff",
  },
  emerald: {
    bgColor: "#f0fdf4",
    textColor: "#1a1a2e",
    linkColor: "#059669",
    headerColor: "#047857",
    borderColor: "#a7f3d0",
    accentColor: "#34d399",
    boxBg: "#ffffff",
  },
  midnight: {
    bgColor: "#f5f6ff",
    textColor: "#1a1a2e",
    linkColor: "#4f46e5",
    headerColor: "#4338ca",
    borderColor: "#c7d2fe",
    accentColor: "#6366f1",
    boxBg: "#ffffff",
  },
  neon: {
    bgColor: "#fafafa",
    textColor: "#1a1a2e",
    linkColor: "#0891b2",
    headerColor: "#0e7490",
    borderColor: "#e5e5e5",
    accentColor: "#06b6d4",
    boxBg: "#ffffff",
  },
  blood: {
    bgColor: "#fef2f2",
    textColor: "#1a1a2e",
    linkColor: "#dc2626",
    headerColor: "#b91c1c",
    borderColor: "#fecaca",
    accentColor: "#ef4444",
    boxBg: "#ffffff",
  },
  cosmic: {
    bgColor: "#f5f3ff",
    textColor: "#1a1a2e",
    linkColor: "#7c3aed",
    headerColor: "#6d28d9",
    borderColor: "#ddd6fe",
    accentColor: "#8b5cf6",
    boxBg: "#ffffff",
  },
  miami: {
    bgColor: "#f0fdfa",
    textColor: "#1a1a2e",
    linkColor: "#0d9488",
    headerColor: "#0f766e",
    borderColor: "#ccfbf1",
    accentColor: "#14b8a6",
    boxBg: "#ffffff",
  },
  honeycomb: {
    bgColor: "#fefce8",
    textColor: "#1a1510",
    linkColor: "#d97706",
    headerColor: "#b45309",
    borderColor: "#fde68a",
    accentColor: "#f59e0b",
    boxBg: "#ffffff",
  },
  // LiTT Signature — tokens lifted from the approved homepage mockup
  // (--bg #FFFFFF, --ink #0E1510, --accent #177A36, --accent-deep #0C5A26,
  // --line #CFDEC4). This light table is the original Signature design and
  // never changes; dark mode has its own authored variant in
  // darkSkins.signature (owner decision, 2026-11-14).
  signature: {
    bgColor: "#FFFFFF",
    textColor: "#0E1510",
    linkColor: "#177A36",
    headerColor: "#0C5A26",
    borderColor: "#CFDEC4",
    accentColor: "#177A36",
    boxBg: "#FFFFFF",
  },
  // Neon Grove is DARK-LOCKED by design (same precedent as signature's
  // light-lock): the approved design is a dark design, so the "light"
  // entry carries the same dark tokens — a mode flip must never repaint
  // it into a light theme it was never designed as.
  "neon-grove": {
    bgColor: "#050D10",
    textColor: "#F5FAF7",
    linkColor: "#39FF88",
    headerColor: "#39FF88",
    borderColor: "#102F23",
    accentColor: "#00E85D",
    boxBg: "#0C2020",
    textMuted: "#A5B8B5",
  },
};

// Accent color overrides
const accentOverrides: Record<
  AccentColor,
  { linkColor: string; headerColor: string; accentColor: string }
> = {
  "neon-green": {
    linkColor: "#22d3ee",
    headerColor: "#67e8f9",
    accentColor: "#06b6d4",
  },
  "hot-pink": {
    linkColor: "#f472b6",
    headerColor: "#fbcfe8",
    accentColor: "#ec4899",
  },
  "electric-blue": {
    linkColor: "#60a5fa",
    headerColor: "#93c5fd",
    accentColor: "#3b82f6",
  },
  "cyber-yellow": {
    linkColor: "#fbbf24",
    headerColor: "#fcd34d",
    accentColor: "#f59e0b",
  },
  "matrix-green": {
    linkColor: "#a78bfa",
    headerColor: "#c4b5fd",
    accentColor: "#8b5cf6",
  },
  "sunset-orange": {
    linkColor: "#fb923c",
    headerColor: "#fdba74",
    accentColor: "#f97316",
  },
  "ocean-blue": {
    linkColor: "#38bdf8",
    headerColor: "#7dd3fc",
    accentColor: "#0ea5e9",
  },
  "purple-haze": {
    linkColor: "#c084fc",
    headerColor: "#ddd6fe",
    accentColor: "#a855f7",
  },
  // PR-G: canonical product accent (J1 PRIMARY_ACCENT_DECISION = lime, decided).
  // brand.primary lime candidate #a8ff2f; link/header are lime-family tints.
  lime: {
    linkColor: "#bef264",
    headerColor: "#d9f99d",
    accentColor: "#a8ff2f",
  },
  // LiTT Signature: deep green family from the approved homepage mockup —
  // links sit on true white, so they use the readable mockup accent green
  // (#177A36) rather than the pale lime tints used on dark skins.
  "signature-green": {
    linkColor: "#177A36",
    headerColor: "#0C5A26",
    accentColor: "#177A36",
  },
  // Neon Grove: bright green links/headers over the deep-teal dark,
  // accent is the mockup's primary neon green.
  "neon-grove": {
    linkColor: "#39FF88",
    headerColor: "#39FF88",
    accentColor: "#00E85D",
  },
};

// Visual pack — a complete preset that applies multiple theme settings at once
export interface VisualPack {
  id: string;
  name: string;
  description: string;
  themeMode: ThemeMode;
  skin: SkinPreset;
  accent: AccentColor;
  backgroundMode: BackgroundMode;
  layoutStyle: LayoutStyle;
  wallpaperId?: string;
  overlayOpacity?: number;
  effects?: {
    glow: boolean;
    particles: boolean;
    motion: boolean;
  };
}

export const VISUAL_PACKS: VisualPack[] = [
  {
    // PROVISIONAL NAME — "LiTT Signature" is a working name (Larry can
    // rename in this one entry). The approved homepage design as a theme:
    // true-white surfaces worked into deep green, lime accents, soft glow.
    // themeMode "light" + the "signature" skin's light tokens present the
    // design as designed; the skin also has an authored dark variant for
    // users who pick Dark themselves (owner decision, 2026-11-14).
    id: "litt-signature",
    name: "LiTT Signature",
    description:
      "True-white surfaces worked into deep green with lime accents and a soft glow — the approved homepage design",
    themeMode: "light",
    skin: "signature",
    accent: "signature-green",
    backgroundMode: "minimal",
    layoutStyle: "classic",
    effects: { glow: true, particles: false, motion: true },
    // The preset must BE the whole look: without a wallpaperId,
    // applying Signature left the previous wallpaper (and its dark
    // overlay veil) in place, so the app still rendered dark after
    // the preset showed "Active" (verified live on Larry's account).
    wallpaperId: "minimal",
    overlayOpacity: 0,
  },
  {
    // Neon Grove — from the approved Projects mockup (2026-11-13,
    // Projects redesign Decisions A–D): futuristic dark, neon green.
    // Ships as a SELECTABLE pack only; it does NOT replace the LiTT
    // Signature platform default, and no page forces it (Larry's
    // all-light ruling, 2026-11-13, superseded the /projects scoping
    // in Decision A).
    id: "neon-grove",
    name: "Neon Grove",
    description:
      "Futuristic deep-teal dark with neon-green energy — the approved Projects design standard",
    themeMode: "dark",
    skin: "neon-grove",
    accent: "neon-grove",
    backgroundMode: "minimal",
    layoutStyle: "classic",
    wallpaperId: "minimal",
    overlayOpacity: 0,
    effects: { glow: true, particles: false, motion: true },
  },
  {
    id: "honeycomb-core",
    name: "Honeycomb Core",
    description: "Amber gold palette with hexagonal structure and warm glow",
    themeMode: "dark",
    skin: "honeycomb",
    accent: "cyber-yellow",
    backgroundMode: "nebula",
    layoutStyle: "honeycomb",
    wallpaperId: "honeycomb",
    effects: { glow: true, particles: true, motion: true },
  },
  {
    id: "littree-forest",
    name: "LiTTree Forest",
    description: "Deep emerald greens with glass panels over a midnight forest",
    themeMode: "dark",
    skin: "emerald",
    accent: "matrix-green",
    backgroundMode: "constellation",
    layoutStyle: "glass",
    wallpaperId: "forest",
    overlayOpacity: 0.72,
    effects: { glow: false, particles: true, motion: true },
  },
  {
    id: "cyber-lab",
    name: "Cyber Lab",
    description: "Electric blue neon over a cyberpunk grid",
    themeMode: "dark",
    skin: "cyberpunk",
    accent: "electric-blue",
    backgroundMode: "holo",
    layoutStyle: "glass",
    wallpaperId: "cyberpunk",
    effects: { glow: true, particles: false, motion: false },
  },
  {
    id: "retro-arcade",
    name: "Retro Arcade",
    description: "Warm retro palette with arcade-style layout",
    themeMode: "dark",
    skin: "retro",
    accent: "sunset-orange",
    backgroundMode: "waves",
    layoutStyle: "arcade",
    wallpaperId: "sunset",
    effects: { glow: true, particles: false, motion: true },
  },
  {
    id: "midnight-os",
    name: "Midnight OS",
    description: "Clean minimal dark interface for focused work",
    themeMode: "dark",
    skin: "midnight",
    accent: "electric-blue",
    backgroundMode: "minimal",
    layoutStyle: "minimal",
    wallpaperId: "default",
    effects: { glow: false, particles: false, motion: false },
  },
  {
    id: "terminal-pro",
    name: "Terminal Pro",
    description: "Matrix-green monospace energy for builders",
    themeMode: "dark",
    skin: "neon",
    accent: "neon-green",
    backgroundMode: "constellation",
    layoutStyle: "terminal",
    wallpaperId: "matrix",
    effects: { glow: true, particles: true, motion: true },
  },
  {
    id: "holo-command",
    name: "Holo Command",
    description: "LiTT's signature violet command center with glass workflow rails",
    themeMode: "dark",
    skin: "volcanic",
    accent: "purple-haze",
    backgroundMode: "holo",
    layoutStyle: "glass",
    wallpaperId: "afterglow",
    overlayOpacity: 0.58,
    effects: { glow: true, particles: false, motion: true },
  },
  {
    id: "cosmic-creator",
    name: "Cosmic Creator",
    description: "Deep-space canvas with vivid pink energy for image and video work",
    themeMode: "dark",
    skin: "cosmic",
    accent: "hot-pink",
    backgroundMode: "nebula",
    layoutStyle: "glass",
    wallpaperId: "liquid-signal",
    overlayOpacity: 0.52,
    effects: { glow: true, particles: true, motion: true },
  },
  {
    id: "arctic-focus",
    name: "Arctic Focus",
    description: "Crisp blue minimal workspace tuned for long focused sessions",
    themeMode: "dark",
    skin: "arctic",
    accent: "ocean-blue",
    backgroundMode: "minimal",
    layoutStyle: "minimal",
    wallpaperId: "crystal",
    overlayOpacity: 0.76,
    effects: { glow: false, particles: false, motion: false },
  },
  {
    id: "miami-night",
    name: "Miami Night",
    description: "High-energy synthwave panels with neon arcade character",
    themeMode: "dark",
    skin: "miami",
    accent: "hot-pink",
    backgroundMode: "waves",
    layoutStyle: "arcade",
    wallpaperId: "tokyo",
    overlayOpacity: 0.6,
    effects: { glow: true, particles: false, motion: true },
  },
];

// Default theme — LiTT Signature (Larry's standing design order,
// 2026-11-10): the approved white-into-green look is what the app
// renders BY DEFAULT, field-for-field the litt-signature visual pack.
// It was previously a dark theme (volcanic/nebula) with Signature as
// an opt-in preset, so every account that had not explicitly picked
// Signature rendered dark — the "my theme is not right" complaint.
// Other presets remain selectable in Settings → Appearance.
const defaultTheme: Theme = {
  // Larry, 2026-12-10: restore the original LiTT dark theme (charcoal
  // Signature skin, green/lime accent voice) as the factory default.
  // The 2026-11-13 all-light default is superseded; Light remains a
  // selectable mode in Settings -> Appearance.
  mode: "dark",
  skin: "signature",
  accent: "signature-green",
  backgroundMode: "minimal",
  layoutStyle: "classic",
};

/**
 * A stored theme that merely repeats a former factory default is NOT
 * an explicit user choice: the save effect persists the running theme
 * on mount, so users who never picked anything carry the old default
 * in storage. Those resolve to the current defaultTheme; anything
 * else stored — a real choice, or any theme carrying customColors —
 * wins unchanged. (Extends the migration precedent this file already
 * applied to the sunset-orange/constellation factory default.)
 */
function isLegacyFactoryDefault(t: Theme): boolean {
  if (t.customColors) return false;
  // The 2026-11-13..2026-12-10 factory default (light Signature) was
  // persisted on mount for every user who never picked a theme, so an
  // exact copy in storage is the old default, not a choice — it
  // resolves to the restored dark default (Larry, 2026-12-10).
  if (
    t.mode === "light" &&
    t.skin === "signature" &&
    t.accent === "signature-green" &&
    t.backgroundMode === "minimal" &&
    t.layoutStyle === "classic"
  ) {
    return true;
  }
  if (t.mode !== "dark" || t.skin !== "volcanic") return false;
  return (
    (t.accent === "sunset-orange" && t.backgroundMode === "constellation") ||
    (t.accent === "lime" && t.backgroundMode === "nebula")
  );
}

/**
 * Staging fail #2/#10 (2026-12-27): the legacy-default migration above
 * matches on literal field values, with no way to tell "never chose
 * anything" apart from "chose exactly this on purpose." Signature/
 * signature-green/minimal/classic is also the ONLY skin+accent+
 * background+layout combination most accounts ever have, so any
 * account on those defaults that explicitly picks Light mode produces
 * a theme object that is byte-for-byte the migration's trigger — it
 * gets silently flipped back to dark on every reload, forever, with
 * no way out. `modeExplicitlyChosen` (set once Theme Mode is ever
 * clicked — see setMode below) opts a session out of the migration
 * check entirely: once the user has touched the toggle, their stored
 * theme is trusted as-is, same as any other real choice.
 */
export function resolveInitialTheme(
  storedRaw: string | null,
  modeExplicitlyChosen = false,
): Theme {
  if (!storedRaw) return defaultTheme;
  try {
    const saved = JSON.parse(storedRaw) as Theme;
    if (!modeExplicitlyChosen && isLegacyFactoryDefault(saved)) return defaultTheme;
    return saved;
  } catch {
    return defaultTheme;
  }
}

const THEME_MODE_EXPLICIT_KEY = "litlabs-theme-mode-explicit";

// Context
interface ThemeContextType {
  theme: Theme;
  resolvedColors: {
    bgColor: string;
    textColor: string;
    textMuted: string;
    linkColor: string;
    headerColor: string;
    borderColor: string;
    accentColor: string;
    boxBg: string;
    success: string;
    warning: string;
  };
  tokens: {
    background: string;
    surface: string;
    surfaceElevated: string;
    border: string;
    text: string;
    textMuted: string;
    textInverse: string;
    primary: string;
    secondary: string;
    success: string;
    warning: string;
    danger: string;
    focus: string;
  };
  setMode: (mode: ThemeMode) => void;
  setSkin: (skin: SkinPreset) => void;
  setAccent: (accent: AccentColor) => void;
  setBackgroundMode: (mode: BackgroundMode) => void;
  setLayoutStyle: (style: LayoutStyle) => void;
  applyVisualPack: (packId: string) => void;
  setCustomColors: (colors: {
    bgColor?: string;
    textColor?: string;
    linkColor?: string;
    headerColor?: string;
    borderColor?: string;
    accentColor?: string;
    boxBg?: string;
  }) => void;
  resetTheme: () => void;
}

// Helper: produce a muted variant with safe contrast for small text.
// We lighten the base text color toward white so it never drops below ~4.5:1
// on the matching dark background.
function mixMuted(hex: string): string {
  const c = hex.replace("#", "");
  if (c.length !== 6) return "#c4c4d4";
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  const mix = (v: number) => Math.round(v + (235 - v) * 0.45);
  const to2 = (v: number) => v.toString(16).padStart(2, "0");
  return `#${to2(mix(r))}${to2(mix(g))}${to2(mix(b))}`;
}

/**
 * The mode actually rendered. "system" follows the OS color scheme
 * (prefers-color-scheme); the explicit modes render as stored. Before
 * 2026-11-14 "system" was a label only — it silently behaved like dark.
 */
export function resolveEffectiveMode(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): "dark" | "light" {
  if (mode === "system") return systemPrefersDark ? "dark" : "light";
  return mode;
}

export function getResolvedColors(t: Theme, systemPrefersDark = false) {
  // Get base skin based on the effective (rendered) mode
  const effectiveMode = resolveEffectiveMode(t.mode, systemPrefersDark);
  const baseSkins = effectiveMode === "light" ? lightSkins : darkSkins;
  const skinColors = baseSkins[t.skin];

  // Apply custom colors if set
  const custom = t.customColors || {};

  // Apply accent override if not custom. One identity exception: the
  // Signature skin paired with its own signature-green accent is not a
  // foreign override — the accent IS the skin's identity color, and the
  // override table only carries the light-mode greens (#177A36/#0C5A26),
  // which would stomp the authored dark tokens back to light values and
  // leave headers unreadable on dark surfaces. In dark mode the skin's
  // own dark link/header/accent tokens win for that pairing. (In light
  // mode the override and the skin tokens are identical, so nothing
  // changes there; every other skin/accent pairing is untouched.)
  const signatureIdentityDark =
    effectiveMode === "dark" &&
    t.skin === "signature" &&
    t.accent === "signature-green";
  const accent =
    custom.accentColor || signatureIdentityDark
      ? null
      : accentOverrides[t.accent];

  return {
    bgColor: custom.bgColor || skinColors.bgColor,
    textColor: custom.textColor || skinColors.textColor,
    // A skin may specify its exact muted tone (Neon Grove); the rest
    // derive it from the text color as before.
    textMuted:
      skinColors.textMuted ??
      mixMuted(custom.textColor || skinColors.textColor),
    linkColor: accent?.linkColor || custom.linkColor || skinColors.linkColor,
    headerColor:
      accent?.headerColor || custom.headerColor || skinColors.headerColor,
    borderColor: custom.borderColor || skinColors.borderColor,
    accentColor:
      accent?.accentColor || custom.accentColor || skinColors.accentColor,
    boxBg: custom.boxBg || skinColors.boxBg,
    success: "#25e08a",
    warning: "#ffb020",
  };
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(defaultTheme);

  // Live OS color-scheme for "system" mode: read prefers-color-scheme
  // once, then follow it as the OS flips.
  const [systemPrefersDark, setSystemPrefersDark] = useState(false);
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemPrefersDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) =>
      setSystemPrefersDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolvedColors = getResolvedColors(theme, systemPrefersDark);
  const semanticTokens = {
    background: resolvedColors.bgColor,
    surface: resolvedColors.boxBg,
    surfaceElevated: resolvedColors.boxBg,
    border: resolvedColors.borderColor,
    text: resolvedColors.textColor,
    textMuted: resolvedColors.textMuted,
    textInverse: resolvedColors.bgColor,
    primary: resolvedColors.accentColor,
    secondary: resolvedColors.linkColor,
    success: resolvedColors.success,
    warning: resolvedColors.warning,
    danger: "#ef4444",
    focus: resolvedColors.accentColor,
  };
  const tokens = { ...resolvedColors, ...semanticTokens };

  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setMounted(true));
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (!mounted) return;
    try {
      // Stored explicit choices win; a stored repeat of a former
      // factory default is not a choice and resolves to the current
      // (LiTT Signature) default — see resolveInitialTheme. Once the
      // user has ever touched the mode toggle themselves, that
      // migration no longer applies to them (see THEME_MODE_EXPLICIT_KEY).
      setTheme(
        resolveInitialTheme(
          localStorage.getItem("litlabs-theme"),
          localStorage.getItem(THEME_MODE_EXPLICIT_KEY) === "1",
        ),
      );
    } catch {
      /* ignore */
    }
  }, [mounted]);

  // Save to localStorage on change
  useEffect(() => {
    if (mounted) {
      localStorage.setItem("litlabs-theme", JSON.stringify(theme));
      // Apply CSS variables
      const root = document.documentElement;
      const colors = getResolvedColors(theme, systemPrefersDark);
      root.style.setProperty("--bg-color", colors.bgColor);
      root.style.setProperty("--text-color", colors.textColor);
      root.style.setProperty("--link-color", colors.linkColor);
      root.style.setProperty("--header-color", colors.headerColor);
      root.style.setProperty("--border-color", colors.borderColor);
      root.style.setProperty("--accent-color", colors.accentColor);
      root.style.setProperty("--box-bg", colors.boxBg);
      root.dataset.themeMode = theme.mode;
      root.dataset.themeSkin = theme.skin;
      root.dataset.layoutStyle = theme.layoutStyle;
      root.dataset.backgroundMode = theme.backgroundMode;
    }
  }, [theme, mounted, systemPrefersDark]);

  const setMode = (mode: ThemeMode) => {
    try {
      localStorage.setItem(THEME_MODE_EXPLICIT_KEY, "1");
    } catch {
      /* ignore */
    }
    setTheme((prev) => ({ ...prev, mode }));
  };

  const setSkin = (skin: SkinPreset) => {
    setTheme((prev) => ({ ...prev, skin }));
  };

  const setAccent = (accent: AccentColor) => {
    setTheme((prev) => ({ ...prev, accent }));
  };

  const setBackgroundMode = (backgroundMode: BackgroundMode) => {
    setTheme((prev) => ({ ...prev, backgroundMode }));
  };

  const setLayoutStyle = (layoutStyle: LayoutStyle) => {
    setTheme((prev) => ({ ...prev, layoutStyle }));
  };

  const applyVisualPack = (packId: string) => {
    const pack = VISUAL_PACKS.find((p) => p.id === packId);
    if (!pack) return;
    setTheme((prev) => ({
      ...prev,
      mode: pack.themeMode,
      skin: pack.skin,
      accent: pack.accent,
      backgroundMode: pack.backgroundMode,
      layoutStyle: pack.layoutStyle,
      customColors: undefined,
    }));
  };

  const setCustomColors = (colors: {
    bgColor?: string;
    textColor?: string;
    linkColor?: string;
    headerColor?: string;
    borderColor?: string;
    accentColor?: string;
    boxBg?: string;
  }) => {
    setTheme((prev) => ({
      ...prev,
      customColors: { ...prev.customColors, ...colors },
    }));
  };

  const resetTheme = () => {
    setTheme(defaultTheme);
  };

  return (
    <ThemeContext.Provider
      value={{
        theme,
        resolvedColors,
        tokens,
        setMode,
        setSkin,
        setAccent,
        setBackgroundMode,
        setLayoutStyle,
        applyVisualPack,
        setCustomColors,
        resetTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return context;
}

export const ACCENT_MAP: Record<AccentColor, { hex: string }> = {
  "lime": { hex: "#a8ff2f" },
  "neon-green": { hex: "#06b6d4" },
  "hot-pink": { hex: "#ec4899" },
  "electric-blue": { hex: "#3b82f6" },
  "cyber-yellow": { hex: "#f59e0b" },
  "matrix-green": { hex: "#8b5cf6" },
  "sunset-orange": { hex: "#f97316" },
  "ocean-blue": { hex: "#0ea5e9" },
  "purple-haze": { hex: "#a855f7" },
  "signature-green": { hex: "#177A36" },
  "neon-grove": { hex: "#00E85D" },
};

export { darkSkins, lightSkins, accentOverrides, defaultTheme };

/*
 * Neon Grove note (2026-11-13): the pack stays registered above as a
 * user-selectable theme, but NO page scopes itself to it anymore.
 * Larry's all-light ruling later the same day superseded Decision A's
 * /projects scoping — every page, /projects included, renders in the
 * user's normal theme (default LiTT Signature light) via useTheme().
 * The former getNeonGroveColors() page-scoping helper was removed
 * with that rework (branch agent/projects-light-unify).
 */

/* ------------------------------------------------------------------ */
/*  Global CRT Toggle — single source of truth for scanline overlay    */
/* ------------------------------------------------------------------ */
export function useCrtToggle() {
  const [crtEnabled, setCrtEnabled] = useState(() => {
    if (typeof window === "undefined") return false;
    const val = localStorage.getItem("crt_global_scanlines");
    return val === null ? false : val === "true";
  });
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setHydrated(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const toggleCrt = useCallback(
    (next?: boolean) => {
      const nextVal = next !== undefined ? next : !crtEnabled;
      setCrtEnabled(nextVal);
      localStorage.setItem("crt_global_scanlines", String(nextVal));
    },
    [crtEnabled],
  );

  return { crtEnabled: hydrated ? crtEnabled : false, toggleCrt };
}
