// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import {
  getWebBrowsingEnabled,
  setWebBrowsingEnabled,
  WEB_BROWSING_STORAGE_KEY,
} from "./web-browsing-preference";

describe("web browsing preference", () => {
  beforeEach(() => window.localStorage.clear());

  it("defaults ON so lookup questions browse out of the box", () => {
    expect(getWebBrowsingEnabled()).toBe(true);
  });

  it("persists off and back on across reads (reload)", () => {
    setWebBrowsingEnabled(false);
    expect(window.localStorage.getItem(WEB_BROWSING_STORAGE_KEY)).toBe("off");
    expect(getWebBrowsingEnabled()).toBe(false);
    setWebBrowsingEnabled(true);
    expect(getWebBrowsingEnabled()).toBe(true);
  });
});
