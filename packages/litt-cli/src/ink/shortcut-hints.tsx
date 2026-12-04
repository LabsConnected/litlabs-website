/**
 * ShortcutHints — the keyboard shortcut reference row.
 *
 * Every hint here must name a binding that actually exists in
 * app.tsx's appShortcutHandler / the composer — no fabricated
 * capabilities (owner acceptance 2026-12-04).
 *
 * Wide:     tab mode   ctrl+k commands   f2 model   ctrl+l clear
 * Narrow:   ctrl+k · f2 · esc
 */

import React from "react";
import { Box, Text } from "ink";
import type { LayoutBand } from "./use-terminal-size.js";

export interface ShortcutHintsProps {
  band: LayoutBand;
}

export function ShortcutHints({ band }: ShortcutHintsProps): React.ReactElement {
  if (band === "narrow") {
    return (
      <Box>
        <Text dimColor>{" ctrl+k · f2 · esc"}</Text>
      </Box>
    );
  }

  return (
    <Box>
      <Text dimColor>
        {" tab mode   ctrl+k commands   f2 model   ctrl+l clear"}
      </Text>
    </Box>
  );
}
