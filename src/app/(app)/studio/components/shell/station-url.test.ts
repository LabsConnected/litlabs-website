import { describe, it, expect } from "vitest";
import {
  boardPanelToStation,
  boardPanelToToolParam,
  CENTER_STATIONS,
  centerStation,
  resolveInitialStation,
  stationToToolParam,
  toolParamToCanvasDesignMode,
  toolParamToStation,
} from "./station-url";

describe("station ⟷ URL", () => {
  it("every center station round-trips through ?tool=", () => {
    for (const s of CENTER_STATIONS) {
      expect(toolParamToStation(stationToToolParam(s))).toBe(s);
    }
  });

  it("tool=preview always means the Preview station", () => {
    expect(toolParamToStation("preview")).toBe("preview");
  });

  it("plan is never a center station", () => {
    expect(CENTER_STATIONS).not.toContain("plan");
    expect(centerStation("plan")).toBe("preview");
    expect(stationToToolParam("plan")).toBe("preview");
    expect(toolParamToStation("plan")).toBe("preview");
  });

  it("assets never round-trips into the non-studio Assets page", () => {
    expect(stationToToolParam("assets")).not.toBe("assets");
  });

  it("unknown tools make no station claim", () => {
    expect(toolParamToStation(null)).toBeNull();
    expect(toolParamToStation("agents")).toBeNull();
    expect(toolParamToStation("workflows")).toBeNull();
  });

  it("an explicit deep link beats the remembered task surface", () => {
    // The acceptance failure: task remembered "plan", URL said preview.
    expect(resolveInitialStation("preview", "plan")).toBe("preview");
    expect(resolveInitialStation("browser", "code")).toBe("browser");
    expect(resolveInitialStation(null, "code")).toBe("code");
    expect(resolveInitialStation(null, "plan")).toBe("preview");
    expect(resolveInitialStation(undefined, null)).toBe("preview");
  });
});

describe("Canvas & Design landing (Phase 2)", () => {
  it("?tool=design and ?tool=canvas land on the same station (design surface)", () => {
    expect(toolParamToStation("design")).toBe("design");
    expect(toolParamToStation("canvas")).toBe("design");
  });

  it("design preselects Design mode; canvas/build preselect Build mode", () => {
    expect(toolParamToCanvasDesignMode("design")).toBe("design");
    expect(toolParamToCanvasDesignMode("canvas")).toBe("build");
    expect(toolParamToCanvasDesignMode("build")).toBe("build");
    expect(toolParamToCanvasDesignMode("preview")).toBeNull();
    expect(toolParamToCanvasDesignMode(null)).toBeNull();
  });

  it("?tool=media lands on the Media stage's images surface", () => {
    expect(toolParamToStation("media")).toBe("images");
  });
});

describe("Board panel ⟷ URL (phone test 2026-12-30)", () => {
  it("front panel names the tool: Images is tool=images, never preview", () => {
    expect(boardPanelToToolParam("media")).toBe("images");
    expect(boardPanelToToolParam("code")).toBe("code");
    expect(boardPanelToToolParam("preview")).toBe("preview");
    expect(boardPanelToToolParam("health")).toBe("checks");
    expect(boardPanelToToolParam(null)).toBeNull();
    expect(boardPanelToToolParam("world")).toBeNull();
  });
  it("summoned panel maps to its stage surface", () => {
    expect(boardPanelToStation("media")).toBe("images");
    expect(boardPanelToStation("code")).toBe("code");
    expect(boardPanelToStation("chat")).toBeNull();
  });
});
