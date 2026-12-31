/**
 * Mobile chat surface resolution for the golden acceptance vehicle.
 *
 * Current intended phone UI (chat-first ruling, 2026-12-17/18/25):
 * a plain Studio entry lands on chat only — the hybrid shell's chat
 * column (`studio-hybrid-chat-column`) with the composer, the slim
 * top bar, and the Board pull-up tab. The Board (Preview and the
 * other tools) opens on demand over the chat and returns through
 * its own Back to chat control.
 *
 * `litt-mobile-sheet` (LiTTMobileSheet) is the retired classic-layout
 * phone body. CommandStudio only mounts it when the hybrid shell is
 * inactive (`isMobileLitt && !studioShellActive`), and the shell is
 * active at every width in the studio destination — so on a plain
 * mobile Studio entry the sheet never appears. A vehicle that waits
 * for it can never pass; that was the 0/10 golden failure on
 * 2026-12-30. This helper drives the surface that actually exists,
 * keeping the sheet only as a legacy fallback for non-studio
 * destinations where it can still mount.
 */

export const MOBILE_CHAT_TEST_IDS = {
  chatColumn: "studio-hybrid-chat-column",
  composerInput: "studio-command-input",
  topbar: "mobile-studio-topbar",
  boardPullup: "studio-hybrid-board-pullup",
  boardRegion: "studio-hybrid-board-region",
  boardBackToChat: "studio-hybrid-board-back-to-chat",
  summonPreview: "studio-summon-preview",
  // Legacy classic-layout surfaces (non-studio destinations only).
  legacySheet: "litt-mobile-sheet",
  legacyBackToChat: "mobile-back-to-chat",
  dockClose: "dock-close",
};

async function isVisible(page, testId) {
  return page.getByTestId(testId).isVisible().catch(() => false);
}

/**
 * Bring the mobile chat to the front and prove the composer is
 * usable. Returns how chat was reached:
 *   "board-closed"  Board sheet was up; returned via its Back to chat
 *   "legacy-return" classic tool surface; returned via Back to chat
 *   "chat"          plain entry — chat column already front
 *   "legacy-sheet"  classic LiTT sheet already open
 * Throws (composer wait timeout) if no chat surface materializes —
 * a real mobile bug must still fail the run, not be papered over.
 */
export async function ensureMobileChatVisible(page, { timeout = 20_000 } = {}) {
  const composer = page.getByTestId(MOBILE_CHAT_TEST_IDS.composerInput);

  // The Board sheet overlays the chat column, so the composer can
  // report "visible" while covered. Check for the Board's own
  // Back to chat FIRST, before trusting composer visibility.
  if (await isVisible(page, MOBILE_CHAT_TEST_IDS.boardBackToChat)) {
    await page.getByTestId(MOBILE_CHAT_TEST_IDS.boardBackToChat).click();
    await composer.waitFor({ state: "visible", timeout });
    return "board-closed";
  }

  // Classic-layout tool surface: the slim top bar carries Back to chat.
  if (await isVisible(page, MOBILE_CHAT_TEST_IDS.legacyBackToChat)) {
    await page.getByTestId(MOBILE_CHAT_TEST_IDS.legacyBackToChat).click();
    await composer.waitFor({ state: "visible", timeout });
    return "legacy-return";
  }

  // The Developer Tools drawer owns the surface while open; close it
  // through the same visible control a user would use.
  if (await isVisible(page, MOBILE_CHAT_TEST_IDS.dockClose)) {
    await page.getByTestId(MOBILE_CHAT_TEST_IDS.dockClose).click();
    await page.waitForTimeout(250);
  }

  if (await isVisible(page, MOBILE_CHAT_TEST_IDS.composerInput)) {
    return (await isVisible(page, MOBILE_CHAT_TEST_IDS.legacySheet))
      ? "legacy-sheet"
      : "chat";
  }

  // Plain entry may still be hydrating — wait for the composer in
  // the chat column, never for the retired sheet.
  await composer.waitFor({ state: "visible", timeout });
  return (await isVisible(page, MOBILE_CHAT_TEST_IDS.legacySheet))
    ? "legacy-sheet"
    : "chat";
}

/**
 * Open the Board's Preview panel the way a phone user does: pull the
 * Board sheet up from its standing tab, then pick Preview in the
 * sheet's tool strip. No-op paths return how Preview was reached:
 *   "board-open"   Board already up; Preview tab selected
 *   "board-pullup" pulled the Board up, then selected Preview
 *   "already"      no Board affordance (legacy surface) — caller
 *                  falls back to polling the iframe directly
 */
export async function openMobileBoardPreview(page, { timeout = 15_000 } = {}) {
  if (await isVisible(page, MOBILE_CHAT_TEST_IDS.boardBackToChat)) {
    const summon = page.getByTestId(MOBILE_CHAT_TEST_IDS.summonPreview);
    if (await summon.isVisible().catch(() => false)) await summon.click();
    return "board-open";
  }
  const pullup = page.getByTestId(MOBILE_CHAT_TEST_IDS.boardPullup);
  if (await pullup.isVisible().catch(() => false)) {
    await pullup.click();
    const summon = page.getByTestId(MOBILE_CHAT_TEST_IDS.summonPreview);
    await summon.waitFor({ state: "visible", timeout }).catch(() => {});
    if (await summon.isVisible().catch(() => false)) await summon.click();
    return "board-pullup";
  }
  return "already";
}
