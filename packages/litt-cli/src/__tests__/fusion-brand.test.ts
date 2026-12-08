/**
 * fusion-brand — LiTT Fusion wordmark invariants.
 *
 * The art is authored ASCII painted with true-color ANSI. These tests
 * pin the invariants that make the mark trustworthy: rectangular grid,
 * segments that reproduce the source rows exactly, the lime i-dot, the
 * purple→lime underline gradient, silver tagline, and the signature
 * diamond's per-state colors.
 */

import { describe, expect, it } from "vitest";
import {
  FUSION_ART,
  FUSION_COMPACT,
  fusionActivityFor,
  fusionDiamondColor,
  fusionSegments,
  mixHex,
} from "../ink/fusion-brand.js";
import { COLORS } from "../ink/colors.js";

function isRectangular(rows: readonly string[]): boolean {
  const w = rows[0]?.length ?? 0;
  return rows.every((r) => r.length === w);
}

describe("FUSION_ART", () => {
  it("is a rectangular grid (no sheared silhouette)", () => {
    expect(isRectangular(FUSION_ART)).toBe(true);
    expect(FUSION_ART.length).toBe(5);
  });

  it("contains the wordmark, i-dot, underline and diamond", () => {
    const all = FUSION_ART.join("\n");
    expect(all).toContain("▪");
    expect(all).toContain("◆");
    expect(all).toContain("╰");
    expect(all).toContain("T H I N K . B U I L D .");
  });
});

describe("fusionSegments", () => {
  it("reproduces each row exactly when segment text is joined", () => {
    for (const row of FUSION_ART) {
      const isTagline = row === FUSION_ART[FUSION_ART.length - 1];
      const joined = fusionSegments(row, {
        tagline: isTagline,
        width: FUSION_ART[0].length,
      })
        .map((s) => s.text)
        .join("");
      expect(joined).toBe(row);
    }
  });

  it("paints the i-dot neon lime", () => {
    const row0 = FUSION_ART[0];
    const segs = fusionSegments(row0, { width: FUSION_ART[0].length });
    const dot = segs.find((s) => s.text.includes("▪"));
    expect(dot?.color).toBe(COLORS.lime);
  });

  it("paints letterforms with a purple gradient (not a flat color)", () => {
    const row1 = FUSION_ART[1];
    const segs = fusionSegments(row1, { width: FUSION_ART[0].length });
    const letterColors = new Set(
      segs.filter((s) => s.text.includes("█")).map((s) => s.color),
    );
    expect(letterColors.size).toBeGreaterThan(1);
    for (const c of letterColors) {
      expect(c).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("gradients the underline from purple toward lime", () => {
    const row3 = FUSION_ART[3];
    const segs = fusionSegments(row3, { width: FUSION_ART[0].length });
    const underline = segs.filter((s) => /[╰─╼]/.test(s.text));
    expect(underline.length).toBeGreaterThan(1);
    const first = underline[0].color!;
    const last = underline[underline.length - 1].color!;
    expect(first).not.toBe(last);
    // Right end must be lime-ward: mixHex sanity — the last segment's
    // green+blue channels dominate red compared to the first.
    const lum = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
    };
    const [r1, , b1] = lum(first);
    const [r2, , b2] = lum(last);
    // Purple→lime: red rises, blue falls toward the lime end.
    expect(r2).toBeGreaterThan(r1);
    expect(b2).toBeLessThan(b1);
  });

  it("paints the tagline muted silver, not purple", () => {
    const tagline = FUSION_ART[FUSION_ART.length - 1];
    const segs = fusionSegments(tagline, {
      tagline: true,
      width: FUSION_ART[0].length,
    });
    const textSegs = segs.filter((s) => s.text.trim().length > 0);
    expect(textSegs.length).toBeGreaterThan(0);
    for (const s of textSegs) expect(s.color).toBe(COLORS.secondary);
  });

  it("paints the diamond with the activity color", () => {
    const row3 = FUSION_ART[3];
    const segs = fusionSegments(row3, {
      width: FUSION_ART[0].length,
      diamondColor: COLORS.lime,
    });
    const diamond = segs.find((s) => s.text.includes("◆"));
    expect(diamond?.color).toBe(COLORS.lime);
  });

  it("ascii mode replaces block glyphs with ASCII-safe characters", () => {
    const joined = fusionSegments(FUSION_ART[0], { ascii: true, width: 27 })
      .map((s) => s.text)
      .join("");
    expect(joined).not.toMatch(/[▄█▪╰─╼◆]/);
    expect(joined).toContain("*");
  });
});

describe("fusionDiamondColor", () => {
  it("idle is dim purple, executing/completed lime, failed amber", () => {
    expect(fusionDiamondColor("idle", 0)).toBe(COLORS.deep);
    expect(fusionDiamondColor("executing", 0)).toBe(COLORS.lime);
    expect(fusionDiamondColor("completed", 0)).toBe(COLORS.lime);
    expect(fusionDiamondColor("failed", 0)).toBe(COLORS.warning);
  });

  it("thinking pulses purple, generating alternates purple/lime", () => {
    expect(fusionDiamondColor("thinking", 0)).not.toBe(
      fusionDiamondColor("thinking", 1),
    );
    expect(fusionDiamondColor("generating", 0)).not.toBe(
      fusionDiamondColor("generating", 1),
    );
    expect([COLORS.brand, COLORS.lime]).toContain(
      fusionDiamondColor("generating", 1),
    );
  });
});

describe("fusionActivityFor", () => {
  it("maps agent lifecycle states to diamond states", () => {
    expect(fusionActivityFor("IDLE", false)).toBe("idle");
    expect(fusionActivityFor("IDLE", true)).toBe("generating");
    expect(fusionActivityFor("UNDERSTANDING", false)).toBe("thinking");
    expect(fusionActivityFor("PLANNING", false)).toBe("thinking");
    expect(fusionActivityFor("READING", false)).toBe("thinking");
    expect(fusionActivityFor("EDITING", false)).toBe("thinking");
    expect(fusionActivityFor("VERIFYING", false)).toBe("thinking");
    expect(fusionActivityFor("APPROVAL", false)).toBe("thinking");
    expect(fusionActivityFor("RUNNING", false)).toBe("executing");
    expect(fusionActivityFor("TESTING", false)).toBe("executing");
    expect(fusionActivityFor("COMPLETE", false)).toBe("completed");
    expect(fusionActivityFor("FAILED", false)).toBe("failed");
    expect(fusionActivityFor("TIMEOUT", false)).toBe("failed");
    expect(fusionActivityFor("CANCELLED", false)).toBe("idle");
  });
});

describe("FUSION_COMPACT", () => {
  it("is a two-row narrow variant with wordmark, diamond and tagline", () => {
    expect(FUSION_COMPACT.length).toBe(2);
    expect(FUSION_COMPACT[0]).toContain("LiTT");
    expect(FUSION_COMPACT[0]).toContain("◆");
    expect(FUSION_COMPACT[1]).toContain("T H I N K . B U I L D .");
    expect(FUSION_COMPACT[0].length).toBeLessThanOrEqual(60);
  });
});

describe("mixHex", () => {
  it("interpolates endpoints exactly", () => {
    expect(mixHex(COLORS.brand, COLORS.lime, 0)).toBe(COLORS.brand);
    expect(mixHex(COLORS.brand, COLORS.lime, 1)).toBe(COLORS.lime);
  });
});
