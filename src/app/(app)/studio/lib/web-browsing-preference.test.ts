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

  it("browsing stays on behind the scenes", () => {
    setWebBrowsingEnabled(false);
    expect(window.localStorage.getItem(WEB_BROWSING_STORAGE_KEY)).toBe("on");
    expect(getWebBrowsingEnabled()).toBe(true);
    setWebBrowsingEnabled(true);
    expect(getWebBrowsingEnabled()).toBe(true);
  });
});
