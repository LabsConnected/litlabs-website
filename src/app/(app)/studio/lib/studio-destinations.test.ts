import { describe, it, expect } from "vitest";
import {
  mapLegacyToolToDestination,
  mapMediaIntentToDestination,
  destinationToLegacyTool,
  resolveCreatorDestination,
  resolveEntryCreateType,
  DESTINATION_LABELS,
  type StudioDestination,
  type StudioMode,
  type WorkspaceStage,
  type CreatorKind,
  type StudioEntryCreateType,
  workspaceStageToMode,
  modeToWorkspaceStage,
  CREATOR_KIND_LABELS,
  DIRECTIVE_STAGES,
  DIRECTIVE_STAGE_LABELS,
  directiveStageToMode,
  modeToDirectiveStage,
} from "./studio-destinations";

describe("studio-destinations", () => {
  it("maps explicit media-generation intents to their real creator surfaces", () => {
    expect(mapMediaIntentToDestination("image")).toEqual({
      destination: "create",
      legacyTool: "image",
      mode: "image",
    });
    expect(mapMediaIntentToDestination("video")).toEqual({
      destination: "create",
      legacyTool: "video",
      mode: "video",
    });
  });

  describe("mapLegacyToolToDestination", () => {
    it("maps home/chat to Studio/Preview (preview is the primary surface)", () => {
      expect(mapLegacyToolToDestination("home")).toEqual({
        destination: "studio",
        legacyTool: "chat",
        mode: "preview",
      });
      expect(mapLegacyToolToDestination("chat")).toEqual({
        destination: "studio",
        legacyTool: "chat",
        mode: "preview",
      });
    });

    it("maps canvas to Studio/Files (Canvas surface)", () => {
      expect(mapLegacyToolToDestination("canvas").destination).toBe("studio");
      expect(mapLegacyToolToDestination("canvas").mode).toBe("files");
      expect(mapLegacyToolToDestination("canvas").legacyTool).toBe("canvas");
    });

    it("maps build to Studio/Work with legacyTool=build (Builder adapter, not ChatTool)", () => {
      const result = mapLegacyToolToDestination("build", "next build");
      expect(result.destination).toBe("studio");
      expect(result.mode).toBe("work");
      expect(result.legacyTool).toBe("build");
      expect(result.command).toBe("next build");
    });

    it("build carries no creation mode — Builder is a surface", () => {
      // Regression: a creation mode on the Builder mapping used to make
      // the mode→stage sync stomp studioMode to "files" on every
      // ?tool=build load, which canonicalized the URL to tool=canvas.
      // The Builder must not claim a creation mode.
      const result = mapLegacyToolToDestination("build");
      expect(result).not.toHaveProperty("littMode");
    });

    it("maps code to Studio/Code", () => {
      expect(mapLegacyToolToDestination("code").destination).toBe("studio");
      expect(mapLegacyToolToDestination("code").mode).toBe("code");
    });

    it("maps preview to Studio/Preview", () => {
      expect(mapLegacyToolToDestination("preview").destination).toBe("studio");
      expect(mapLegacyToolToDestination("preview").mode).toBe("preview");
      expect(mapLegacyToolToDestination("preview").legacyTool).toBe("preview");
    });

    it("maps terminal to Studio/Work with drawer open on Terminal", () => {
      const result = mapLegacyToolToDestination("terminal", "ls -la");
      expect(result.destination).toBe("studio");
      expect(result.mode).toBe("work");
      expect(result.command).toBe("ls -la");
      expect(result.openDrawer).toBe("terminal");
    });

    it("maps workflows to Missions / Forge", () => {
      const result = mapLegacyToolToDestination("workflows");
      expect(result.destination).toBe("missions");
      expect(result.mode).toBe("forge");
    });

    it("maps image/video/audio to Studio chat surface (no mode choice)", () => {
      expect(mapLegacyToolToDestination("image")).toEqual({
        destination: "studio",
        legacyTool: "chat",
        mode: "work",
      });
      expect(mapLegacyToolToDestination("video").mode).toBe("work");
      expect(mapLegacyToolToDestination("audio").mode).toBe("work");
      // No creation mode is ever exposed on the mapping.
      expect(mapLegacyToolToDestination("image")).not.toHaveProperty("littMode");
    });

    it("maps legacy color to Studio work surface (color tool removed)", () => {
      expect(mapLegacyToolToDestination("color").destination).toBe("studio");
      expect(mapLegacyToolToDestination("color").mode).toBe("work");
    });

    it("maps assets to Assets", () => {
      expect(mapLegacyToolToDestination("assets").destination).toBe("assets");
    });

    it("maps agents to Agents", () => {
      expect(mapLegacyToolToDestination("agents").destination).toBe("agents");
    });

    it("maps camera to Studio (capture action, not a destination)", () => {
      expect(mapLegacyToolToDestination("camera").destination).toBe("studio");
    });

    it("maps screen to Studio (capture action, not a destination)", () => {
      expect(mapLegacyToolToDestination("screen").destination).toBe("studio");
    });

    it("maps memory to Studio/Work, not the default fallthrough (regression: ?tool=memory used to silently land on the default case)", () => {
      const result = mapLegacyToolToDestination("memory");
      expect(result.destination).toBe("studio");
      expect(result.mode).toBe("work");
      expect(result.legacyTool).toBe("memory");
    });

    it("maps space to Studio / Work (skybox is a LiTT capability)", () => {
      const result = mapLegacyToolToDestination("space");
      expect(result.destination).toBe("studio");
      expect(result.mode).toBe("work");
    });

    it("maps game to Studio / Work (routing slot, no visible tab yet)", () => {
      const result = mapLegacyToolToDestination("game");
      expect(result.destination).toBe("studio");
      expect(result.legacyTool).toBe("chat");
      expect(result.mode).toBe("work");
    });

    it("maps more tools to More with correct modes", () => {
      expect(mapLegacyToolToDestination("plugins").destination).toBe("more");
      expect(mapLegacyToolToDestination("plugins").mode).toBe("plugins");
      expect(mapLegacyToolToDestination("clibridge").destination).toBe("more");
    });

    it("maps leads to More / Leads (the owner Leads inbox)", () => {
      const result = mapLegacyToolToDestination("leads");
      expect(result.destination).toBe("more");
      expect(result.mode).toBe("leads");
      expect(result.legacyTool).toBe("leads");
    });

    it("maps pipeline (legacy) to Missions/Forge", () => {
      expect(mapLegacyToolToDestination("workflows").destination).toBe("missions");
      expect(mapLegacyToolToDestination("pipeline").destination).toBe("missions");
    });

    it("falls back to Studio/Work for unknown tools", () => {
      expect(mapLegacyToolToDestination("unknown").destination).toBe("studio");
      expect(mapLegacyToolToDestination(null).destination).toBe("studio");
      expect(mapLegacyToolToDestination("").destination).toBe("studio");
    });
  });

  describe("destinationToLegacyTool", () => {
    it("round-trips Studio destinations back to legacy tools", () => {
      expect(destinationToLegacyTool("studio", "work")).toBe("chat");
      expect(destinationToLegacyTool("studio", "code")).toBe("code");
      expect(destinationToLegacyTool("studio", "files")).toBe("canvas");
      expect(destinationToLegacyTool("studio", "preview")).toBe("preview");
    });

    it("Studio/Work + builder surface writes ?tool=build (not chat)", () => {
      // Regression: work mode unconditionally canonicalized to
      // tool=chat, which remaps to mode "preview" — the Builder could
      // never survive a URL round-trip. The builder surface is part of
      // the canonical identity.
      expect(destinationToLegacyTool("studio", "work", "builder")).toBe("build");
      expect(destinationToLegacyTool("studio", "work", "conversation")).toBe("chat");
      expect(destinationToLegacyTool("studio", "work")).toBe("chat");
    });

    it("?tool=build survives a full URL round-trip", () => {
      // state → URL → state must be a fixed point for Builder.
      const url = destinationToLegacyTool("studio", "work", "builder");
      expect(url).toBe("build");
      const mapped = mapLegacyToolToDestination(url);
      expect(mapped.mode).toBe("work");
      expect(mapped.legacyTool).toBe("build");
      // And back to URL again — still build, not chat/preview/canvas.
      expect(
        destinationToLegacyTool(mapped.destination, mapped.mode, "builder"),
      ).toBe("build");
    });

    it("round-trips Create destinations back to legacy tools", () => {
      expect(destinationToLegacyTool("create", "image")).toBe("image");
      expect(destinationToLegacyTool("create", "video")).toBe("video");
      expect(destinationToLegacyTool("create", "audio")).toBe("audio");
      expect(destinationToLegacyTool("create", "music")).toBe("music");
      expect(destinationToLegacyTool("create", "environment")).toBe("space");
      expect(destinationToLegacyTool("create", "game")).toBe("game");
    });

    it("round-trips Assets and Agents", () => {
      expect(destinationToLegacyTool("assets")).toBe("assets");
      expect(destinationToLegacyTool("agents")).toBe("agents");
    });

    it("round-trips Missions destination to workflows", () => {
      expect(destinationToLegacyTool("missions")).toBe("workflows");
    });

    it("round-trips More destinations back to legacy tools", () => {
      expect(destinationToLegacyTool("more", "plugins")).toBe("plugins");
      expect(destinationToLegacyTool("more", "clibridge")).toBe("clibridge");
      expect(destinationToLegacyTool("more", "leads")).toBe("leads");
    });
  });

  describe("DESTINATION_LABELS", () => {
    it("provides labels for all 6 destinations", () => {
      const destinations: StudioDestination[] = ["studio", "create", "assets", "agents", "missions", "more"];
      destinations.forEach((d) => {
        expect(DESTINATION_LABELS[d]).toBeTruthy();
        expect(typeof DESTINATION_LABELS[d]).toBe("string");
      });
    });

    it("uses the exact required labels", () => {
      expect(DESTINATION_LABELS.studio).toBe("Studio");
      expect(DESTINATION_LABELS.create).toBe("Create");
      expect(DESTINATION_LABELS.assets).toBe("Assets");
      expect(DESTINATION_LABELS.agents).toBe("Agents");
      expect(DESTINATION_LABELS.missions).toBe("Missions");
      expect(DESTINATION_LABELS.more).toBe("More");
    });
  });

  describe("WorkspaceStage", () => {
    it("maps plan to work", () => {
      expect(workspaceStageToMode("plan")).toBe("work");
    });

    it("maps canvas to files", () => {
      expect(workspaceStageToMode("canvas")).toBe("files");
    });

    it("maps code to code", () => {
      expect(workspaceStageToMode("code")).toBe("code");
    });

    it("maps preview to preview", () => {
      expect(workspaceStageToMode("preview")).toBe("preview");
    });

    it("reverse-maps work to plan", () => {
      expect(modeToWorkspaceStage("work")).toBe("plan");
    });

    it("reverse-maps files to canvas", () => {
      expect(modeToWorkspaceStage("files")).toBe("canvas");
    });

    it("reverse-maps code to code", () => {
      expect(modeToWorkspaceStage("code")).toBe("code");
    });

    it("reverse-maps preview to preview", () => {
      expect(modeToWorkspaceStage("preview")).toBe("preview");
    });

    it("returns null for design (design is a creator, not a stage)", () => {
      expect(modeToWorkspaceStage("design")).toBeNull();
    });
  });

  describe("CreatorKind", () => {
    it("includes exactly the seven canonical creators", () => {
      const expectedKinds: CreatorKind[] = [
        "image",
        "video",
        "music",
        "audio",
        "design",
        "game",
        "environment",
      ];
      expectedKinds.forEach((kind) => {
        expect(CREATOR_KIND_LABELS[kind]).toBeTruthy();
      });
      expect(Object.keys(CREATOR_KIND_LABELS)).toHaveLength(7);
    });

    it("labels environment as 360°", () => {
      expect(CREATOR_KIND_LABELS.environment).toBe("360°");
    });

    it("labels design as Design", () => {
      expect(CREATOR_KIND_LABELS.design).toBe("Design");
    });

    it("labels game as Game", () => {
      expect(CREATOR_KIND_LABELS.game).toBe("Game");
    });
  });

  describe("resolveCreatorDestination (?creator= deep-links)", () => {
    it("resolves ?creator=image to the Create destination's image mode", () => {
      expect(resolveCreatorDestination("image")).toEqual({
        destination: "create",
        mode: "image",
      });
    });

    it("resolves every CreateMode", () => {
      for (const mode of ["image", "video", "audio", "music", "environment", "game"]) {
        const dest = resolveCreatorDestination(mode);
        expect(dest?.destination).toBe("create");
        expect(dest?.mode).toBe(mode);
      }
    });

    it("returns null for missing, empty, and invalid values (falls through to ?tool=)", () => {
      expect(resolveCreatorDestination(null)).toBeNull();
      expect(resolveCreatorDestination("")).toBeNull();
      expect(resolveCreatorDestination("chat")).toBeNull();
      expect(resolveCreatorDestination("design")).toBeNull();
      expect(resolveCreatorDestination("../../../etc")).toBeNull();
    });
  });

  describe("resolveEntryCreateType (one-chat entry chips)", () => {
    // One-chat entry (Larry's directive, 2026-11-11; ART-20261111-031):
    // the creation-type chips live INSIDE the one chat as entry hints.
    // Each chip's plan must land exactly where the retired hub's chip
    // landed — the hub's hrefs were /studio?creator=website (page-level
    // website start), ?creator=image|video|music|game (Create
    // destination), ?tool=code and ?tool=design (Studio stages) — but
    // executed in place, never as a trip through a separate hub page.
    const kinds: StudioEntryCreateType[] = [
      "website",
      "image",
      "video",
      "music",
      "code",
      "design",
      "game",
    ];

    it("routes Website to the page-level website start, not a creator/tool", () => {
      expect(resolveEntryCreateType("website")).toEqual({ kind: "website-start" });
    });

    it("routes Image/Video/Music/Game to the Create destination in that mode", () => {
      for (const mode of ["image", "video", "music", "game"] as const) {
        expect(resolveEntryCreateType(mode)).toEqual({ kind: "creator", mode });
        // Parity with the hub's ?creator= deep link: the same state the
        // deep link resolves to on load.
        expect(resolveCreatorDestination(mode)).toEqual({
          destination: "create",
          mode,
        });
      }
    });

    it("routes Code/Design to the Studio destination's matching stage tool", () => {
      for (const tool of ["code", "design"] as const) {
        expect(resolveEntryCreateType(tool)).toEqual({ kind: "tool", tool });
        // Parity with the hub's ?tool= deep link.
        const dest = mapLegacyToolToDestination(tool);
        expect(dest.destination).toBe("studio");
        expect(dest.mode).toBe(tool);
      }
    });

    it("covers exactly the seven creation types", () => {
      for (const kind of kinds) {
        expect(resolveEntryCreateType(kind)).toBeTruthy();
      }
    });
  });
});

describe("Directive stages (Phase 2 — Master Build Directive §2)", () => {
  it("presents exactly five stages in Larry's locked order", () => {
    expect(DIRECTIVE_STAGES).toEqual(["plan", "canvas-design", "code", "preview", "media"]);
    expect(DIRECTIVE_STAGE_LABELS["canvas-design"]).toBe("Canvas & Design");
  });

  it("every stage maps to a legacy StudioMode and back", () => {
    for (const stage of DIRECTIVE_STAGES) {
      expect(modeToDirectiveStage(directiveStageToMode(stage))).toBe(stage);
    }
  });

  it("the legacy design mode lands in the Canvas & Design stage (unlike the WorkspaceStage mapping, which has none)", () => {
    // The Phase 1 audit's structural finding: design had NO
    // WorkspaceStage. The Directive adapter is where design gains its
    // stage home — as a mode of Canvas & Design, never a sixth stage.
    expect(modeToWorkspaceStage("design")).toBeNull();
    expect(modeToDirectiveStage("design")).toBe("canvas-design");
    expect(modeToDirectiveStage("files")).toBe("canvas-design");
  });

  it("?tool=design and ?tool=canvas both resolve into the studio destination the stage renders", () => {
    const design = mapLegacyToolToDestination("design");
    const canvas = mapLegacyToolToDestination("canvas");
    expect(design.destination).toBe("studio");
    expect(canvas.destination).toBe("studio");
    // design keeps its legacy mode (which the stage reads as Design
    // mode); canvas keeps the files mode (Build mode).
    expect(design.mode).toBe("design");
    expect(canvas.mode).toBe("files");
    // The mapping's mode field is a loose union across destinations;
    // for the studio destination both values are StudioModes.
    expect(modeToDirectiveStage((design.mode ?? "preview") as StudioMode)).toBe("canvas-design");
    expect(modeToDirectiveStage((canvas.mode ?? "preview") as StudioMode)).toBe("canvas-design");
  });
});
