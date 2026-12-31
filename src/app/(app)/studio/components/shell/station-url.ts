/**
 * Station ⟷ URL — one canonical mapping for the Studio shell.
 *
 * Acceptance run 2026-09-28: the URL said `tool=preview` while the center
 * rendered the Mission/Checkpoints dashboard. Two sources of truth were
 * disagreeing: the URL was written from `studioMode`, while the center
 * rendered `stageSurface` (restored from the task's lastOpenedSurface,
 * which was "plan"). In the shell the URL `tool` param is now written
 * FROM the stage surface and read back INTO it, so the URL, the state and
 * the visible station can never disagree.
 *
 * "plan" is no longer a center station: Mission / Checkpoints / Next
 * actions live in the inspector's Plan tab. Any stored or linked "plan"
 * resolves to the Preview station.
 */
import type { StudioStageSurface } from "./stage-surfaces";
import type { CanvasDesignMode } from "../../lib/studio-destinations";

/** Stations the center may render (plan intentionally excluded). */
export const CENTER_STATIONS: readonly StudioStageSurface[] = [
  "design",
  "preview",
  "browser",
  "code",
  "files",
  "images",
  "assets",
  "deploy",
  "activity",
  "terminal",
];

/**
 * `?tool=` values that collide with a NON-studio destination in the
 * legacy router (e.g. tool=assets opens the Assets page) get a
 * studio-scoped spelling so a round-trip never leaves the Studio.
 */
const STATION_TO_TOOL: Partial<Record<StudioStageSurface, string>> = {
  assets: "project-assets",
  images: "images",
};

const TOOL_TO_STATION: Record<string, StudioStageSurface> = {
  // Canonical station ids
  design: "design",
  preview: "preview",
  browser: "browser",
  code: "code",
  files: "files",
  images: "images",
  "project-assets": "assets",
  deploy: "deploy",
  activity: "activity",
  terminal: "terminal",
  // Legacy spellings
  canvas: "design",
  chat: "preview",
  home: "preview",
  plan: "preview",
  work: "preview",
  build: "design",
  // Phase 2: the Media stage's surface is the images workspace.
  media: "images",
};

/**
 * Phase 2 — which mode of the ONE Canvas & Design stage a `?tool=`
 * value preselects when it lands there. `?tool=design` and
 * `?tool=canvas` both land in the Canvas & Design stage (the legacy
 * floating DesignCanvas tool is retired into it); design preselects
 * Design mode, canvas/build preselect Build mode. null = the param
 * makes no Canvas & Design claim.
 */
export function toolParamToCanvasDesignMode(
  tool: string | null | undefined,
): CanvasDesignMode | null {
  switch (tool) {
    case "design":
      return "design";
    case "canvas":
    case "build":
      return "build";
    default:
      return null;
  }
}

export function stationToToolParam(station: StudioStageSurface): string {
  if (station === "plan") return "preview";
  return STATION_TO_TOOL[station] ?? station;
}

/** null = the param makes no station claim (absent/unknown). */
export function toolParamToStation(tool: string | null | undefined): StudioStageSurface | null {
  if (!tool) return null;
  return TOOL_TO_STATION[tool] ?? null;
}

/**
 * The station the center renders. Never "plan": a stale persisted or
 * linked plan surface resolves to Preview.
 */
export function centerStation(surface: StudioStageSurface): StudioStageSurface {
  return surface === "plan" ? "preview" : surface;
}

/**
 * Initial-load precedence: an explicit, valid `?tool=` deep link wins over
 * the task's remembered surface; otherwise the remembered surface; else
 * Preview.
 */
export function resolveInitialStation(
  urlTool: string | null | undefined,
  remembered: StudioStageSurface | null | undefined,
): StudioStageSurface {
  const fromUrl = toolParamToStation(urlTool);
  if (fromUrl) return fromUrl;
  if (remembered) return centerStation(remembered);
  return "preview";
}

/** Board panel ids that can front the Board (board-types.ts). */
export type BoardPanelUrlId =
  | "chat" | "preview" | "code" | "terminal" | "files" | "health"
  | "deploy" | "media" | "browser" | "activity" | "jobs" | "world";

/**
 * The `?tool=` value naming a front Board panel (phone test
 * 2026-12-30): the URL used to be written from the stage surface,
 * which panel summons never updated — opening Images wrote
 * tool=preview, and the deep-link effect then re-summoned Preview
 * over it. The front panel is the visible truth; the URL names it.
 * null = the panel makes no tool claim (world is parked).
 */
export function boardPanelToToolParam(panel: BoardPanelUrlId | null | undefined): string | null {
  switch (panel) {
    case "chat": return "chat";
    case "preview": return "preview";
    case "media": return "images";
    case "files": return "files";
    case "code": return "code";
    case "browser": return "browser";
    case "terminal": return "terminal";
    case "deploy": return "deploy";
    case "health": return "checks";
    case "activity":
    case "jobs": return "activity";
    default: return null;
  }
}

/** The stage surface a summoned Board panel corresponds to, so
 *  stage-derived state (mounted surfaces, canonical URL) follows
 *  the panel the user actually opened. */
export function boardPanelToStation(panel: BoardPanelUrlId): StudioStageSurface | null {
  switch (panel) {
    case "preview": return "preview";
    case "media": return "images";
    case "files": return "files";
    case "code": return "code";
    case "browser": return "browser";
    case "terminal": return "terminal";
    case "deploy": return "deploy";
    case "health":
    case "activity":
    case "jobs": return "activity";
    default: return null;
  }
}
