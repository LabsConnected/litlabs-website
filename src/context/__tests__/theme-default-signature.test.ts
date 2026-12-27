/**
 * Default theme = LiTT Signature (Larry's standing design order,
 * 2026-11-10): the white-into-green Signature look is what the signed-in
 * app renders BY DEFAULT. Before this change, defaultTheme was a dark
 * theme (mode "dark", skin "volcanic", backgroundMode "nebula") and the
 * Signature pack was only a selectable preset — so every account that
 * had not explicitly picked it rendered dark, which is exactly the
 * "my theme is not right" complaint.
 *
 * Pins:
 *  - defaultTheme IS the Signature combination, field-for-field equal
 *    to the litt-signature visual pack's settings.
 *  - resolveInitialTheme: no stored value → Signature default.
 *  - a stored theme that merely REPEATS a former factory default (the
 *    save effect persisted it for users who never chose anything) is
 *    NOT an explicit choice → resolves to the Signature default. This
 *    extends the migration precedent already in ThemeContext.
 *  - any other stored theme (a real user choice, or anything carrying
 *    customColors) wins unchanged.
 */
import { describe, it, expect } from "vitest";
import {
  VISUAL_PACKS,
  defaultTheme,
  resolveInitialTheme,
  type Theme,
} from "@/context/ThemeContext";

const pack = VISUAL_PACKS.find((p) => p.id === "litt-signature");

describe("default theme is LiTT Signature", () => {
  it("defaultTheme carries the Signature combination", () => {
    expect(defaultTheme.mode).toBe("dark"); // Larry 2026-12-10 restored dark Signature default
    expect(defaultTheme.skin).toBe("signature");
    expect(defaultTheme.accent).toBe("signature-green");
    expect(defaultTheme.backgroundMode).toBe("minimal");
    expect(defaultTheme.layoutStyle).toBe("classic");
  });

  it("defaultTheme matches the litt-signature pack field-for-field", () => {
    expect(pack).toBeDefined();
    expect(pack?.themeMode).toBe("light"); // pack remains the light presentation; factory default is dark (2026-12-10)
    expect(defaultTheme.skin).toBe(pack?.skin);
    expect(defaultTheme.accent).toBe(pack?.accent);
    expect(defaultTheme.backgroundMode).toBe(pack?.backgroundMode);
    expect(defaultTheme.layoutStyle).toBe(pack?.layoutStyle);
  });
});

describe("resolveInitialTheme", () => {
  it("no stored value → the Signature default", () => {
    expect(resolveInitialTheme(null)).toEqual(defaultTheme);
  });

  it("unparseable stored value → the Signature default", () => {
    expect(resolveInitialTheme("{not json")).toEqual(defaultTheme);
  });

  it("the pre-Signature factory default (dark/volcanic/lime/nebula) is not an explicit choice → Signature", () => {
    const legacy: Theme = {
      mode: "dark",
      skin: "volcanic",
      accent: "lime",
      backgroundMode: "nebula",
      layoutStyle: "glass",
    };
    expect(resolveInitialTheme(JSON.stringify(legacy))).toEqual(defaultTheme);
  });

  it("the older factory default (dark/volcanic/sunset-orange/constellation) still migrates → Signature", () => {
    const legacy: Theme = {
      mode: "dark",
      skin: "volcanic",
      accent: "sunset-orange",
      backgroundMode: "constellation",
      layoutStyle: "glass",
    };
    expect(resolveInitialTheme(JSON.stringify(legacy))).toEqual(defaultTheme);
  });

  it("the 2026-11-13 light Signature factory default migrates → dark default", () => {
    const legacy: Theme = { mode: "light", skin: "signature", accent: "signature-green", backgroundMode: "minimal", layoutStyle: "classic" };
    expect(resolveInitialTheme(JSON.stringify(legacy))).toEqual(defaultTheme);
  });

  it("a genuinely chosen stored theme wins unchanged", () => {
    const chosen: Theme = {
      mode: "dark",
      skin: "arctic",
      accent: "ocean-blue",
      backgroundMode: "minimal",
      layoutStyle: "minimal",
    };
    expect(resolveInitialTheme(JSON.stringify(chosen))).toEqual(chosen);
  });

  it("a stored theme carrying customColors wins even on the legacy combination", () => {
    const customized: Theme = {
      mode: "dark",
      skin: "volcanic",
      accent: "lime",
      backgroundMode: "nebula",
      layoutStyle: "glass",
      customColors: { accentColor: "#ff00aa" },
    };
    expect(resolveInitialTheme(JSON.stringify(customized))).toEqual(customized);
  });

  // Staging fail #2/#10 (2026-12-27): Signature/signature-green/minimal/
  // classic is also the combination most accounts are already on, so a
  // Signature-skin account that deliberately picks Light mode produces
  // a theme object identical to the legacy-default trigger above — it
  // was being silently flipped back to dark on every reload, with no
  // way out. `modeExplicitlyChosen` opts a session out of the migration
  // once the user has ever touched the mode toggle (see setMode).
  it("without an explicit mode choice, picking Light on Signature still migrates to dark (unchanged)", () => {
    const pickedLight: Theme = {
      mode: "light",
      skin: "signature",
      accent: "signature-green",
      backgroundMode: "minimal",
      layoutStyle: "classic",
    };
    expect(resolveInitialTheme(JSON.stringify(pickedLight))).toEqual(defaultTheme);
  });

  it("once the user has explicitly touched mode, the same stored theme wins unchanged", () => {
    const pickedLight: Theme = {
      mode: "light",
      skin: "signature",
      accent: "signature-green",
      backgroundMode: "minimal",
      layoutStyle: "classic",
    };
    expect(resolveInitialTheme(JSON.stringify(pickedLight), true)).toEqual(pickedLight);
  });
});
