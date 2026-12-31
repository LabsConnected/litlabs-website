import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import {
  ensureMobileChatVisible,
  openMobileBoardPreview,
  MOBILE_CHAT_TEST_IDS,
} from "../scripts/final-acceptance/mobile-chat-surface.mjs";

// Regression coverage for the 2026-12-30 golden 0/10: the vehicle
// waited for `litt-mobile-sheet` on a plain mobile Studio entry.
// That sheet is the retired classic-layout phone body — CommandStudio
// mounts it only when the hybrid shell is inactive, and the shell is
// active at every width in the studio destination (chat-first
// ruling). Plain entry is chat column + composer + Board pull-up;
// the vehicle must drive that surface instead.

type FakeState = Record<string, boolean>;

function fakePage(state: FakeState, onClick: Record<string, () => void> = {}) {
  const clicks: string[] = [];
  const waits: string[] = [];
  const page = {
    clicks,
    waits,
    async waitForTimeout() {},
    getByTestId(testId: string) {
      return {
        async isVisible() {
          return state[testId] === true;
        },
        async click() {
          clicks.push(testId);
          onClick[testId]?.();
        },
        async waitFor({ state: wanted }: { state: string }) {
          waits.push(testId);
          if (wanted === "visible" && state[testId] !== true) {
            throw new Error(`timeout waiting for ${testId} to be visible`);
          }
        },
      };
    },
  };
  return page;
}

const plainEntry = (): FakeState => ({
  [MOBILE_CHAT_TEST_IDS.chatColumn]: true,
  [MOBILE_CHAT_TEST_IDS.composerInput]: true,
  [MOBILE_CHAT_TEST_IDS.topbar]: true,
  [MOBILE_CHAT_TEST_IDS.boardPullup]: true,
  // Board region hidden, legacy sheet absent — the exact staging state.
  [MOBILE_CHAT_TEST_IDS.boardRegion]: false,
  [MOBILE_CHAT_TEST_IDS.legacySheet]: false,
});

describe("ensureMobileChatVisible", () => {
  it("plain entry: chat column already front, no sheet wait, no clicks", async () => {
    const page = fakePage(plainEntry());
    await expect(ensureMobileChatVisible(page)).resolves.toBe("chat");
    expect(page.clicks).toEqual([]);
    expect(page.waits).not.toContain(MOBILE_CHAT_TEST_IDS.legacySheet);
  });

  it("plain entry still hydrating: waits for the composer, not the sheet", async () => {
    const state = plainEntry();
    state[MOBILE_CHAT_TEST_IDS.composerInput] = false;
    const page = fakePage(state);
    // Composer never appears -> must fail (real bug stays a failure),
    // and the wait must target the composer.
    await expect(ensureMobileChatVisible(page)).rejects.toThrow(
      /studio-command-input/,
    );
    expect(page.waits).toEqual([MOBILE_CHAT_TEST_IDS.composerInput]);
  });

  it("Board sheet up over chat: returns via Board Back to chat first", async () => {
    const state = plainEntry();
    state[MOBILE_CHAT_TEST_IDS.boardBackToChat] = true;
    state[MOBILE_CHAT_TEST_IDS.boardRegion] = true;
    state[MOBILE_CHAT_TEST_IDS.boardPullup] = false;
    const page = fakePage(state, {
      [MOBILE_CHAT_TEST_IDS.boardBackToChat]: () => {
        state[MOBILE_CHAT_TEST_IDS.boardBackToChat] = false;
        state[MOBILE_CHAT_TEST_IDS.boardRegion] = false;
      },
    });
    await expect(ensureMobileChatVisible(page)).resolves.toBe("board-closed");
    expect(page.clicks).toEqual([MOBILE_CHAT_TEST_IDS.boardBackToChat]);
  });

  it("classic tool surface: returns via top-bar Back to chat", async () => {
    const state: FakeState = {
      [MOBILE_CHAT_TEST_IDS.legacyBackToChat]: true,
      [MOBILE_CHAT_TEST_IDS.composerInput]: true,
    };
    const page = fakePage(state);
    await expect(ensureMobileChatVisible(page)).resolves.toBe("legacy-return");
    expect(page.clicks).toEqual([MOBILE_CHAT_TEST_IDS.legacyBackToChat]);
  });

  it("legacy sheet open (non-studio destination) is accepted as chat", async () => {
    const state: FakeState = {
      [MOBILE_CHAT_TEST_IDS.legacySheet]: true,
      [MOBILE_CHAT_TEST_IDS.composerInput]: true,
    };
    const page = fakePage(state);
    await expect(ensureMobileChatVisible(page)).resolves.toBe("legacy-sheet");
    expect(page.clicks).toEqual([]);
  });
});

describe("openMobileBoardPreview", () => {
  it("plain entry: pulls the Board up, then selects Preview", async () => {
    const state = plainEntry();
    const page = fakePage(state, {
      [MOBILE_CHAT_TEST_IDS.boardPullup]: () => {
        state[MOBILE_CHAT_TEST_IDS.boardBackToChat] = true;
        state[MOBILE_CHAT_TEST_IDS.summonPreview] = true;
      },
    });
    await expect(openMobileBoardPreview(page)).resolves.toBe("board-pullup");
    expect(page.clicks).toEqual([
      MOBILE_CHAT_TEST_IDS.boardPullup,
      MOBILE_CHAT_TEST_IDS.summonPreview,
    ]);
  });

  it("Board already up: selects Preview without the pull-up tab", async () => {
    const state = plainEntry();
    state[MOBILE_CHAT_TEST_IDS.boardBackToChat] = true;
    state[MOBILE_CHAT_TEST_IDS.summonPreview] = true;
    state[MOBILE_CHAT_TEST_IDS.boardPullup] = false;
    const page = fakePage(state);
    await expect(openMobileBoardPreview(page)).resolves.toBe("board-open");
    expect(page.clicks).toEqual([MOBILE_CHAT_TEST_IDS.summonPreview]);
  });

  it("no Board affordance (legacy surface): reports already, clicks nothing", async () => {
    const page = fakePage({ [MOBILE_CHAT_TEST_IDS.legacySheet]: true });
    await expect(openMobileBoardPreview(page)).resolves.toBe("already");
    expect(page.clicks).toEqual([]);
  });
});

describe("golden vehicle wiring", () => {
  const script = readFileSync(
    path.resolve(__dirname, "../scripts/final-acceptance/prod-mobile-golden.mjs"),
    "utf-8",
  );

  it("never waits for the retired litt-mobile-sheet to become visible", () => {
    expect(script).not.toMatch(/getByTestId\("litt-mobile-sheet"\)\.waitFor/);
    expect(script).not.toMatch(/\bsheet\.waitFor\(/);
    expect(script).not.toContain("openMobileSheet");
  });

  it("drives chat through the shared surface helper and opens Board Preview on demand", () => {
    expect(script).toContain("ensureMobileChatVisible(page)");
    expect(script).toContain("openMobileBoardPreview(page)");
  });
});
