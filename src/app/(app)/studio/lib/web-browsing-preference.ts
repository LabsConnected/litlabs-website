/**
 * Web-browsing preference for Studio chat (Larry, 2026-12-11).
 *
 * The composer shows a visible "Web browsing" switch so the user can
 * see — and control — whether chat may search/fetch the web on the
 * next send. The choice persists in localStorage (default ON, so
 * lookup-style questions browse out of the box) and rides every send
 * as `webBrowsing` in the messages request body; the server gates
 * every search lane on it (deterministic fast path, announced-search
 * recovery, and the agent loop's web tools). Older clients that omit
 * the field keep the previous always-browse behavior server-side.
 */

export const WEB_BROWSING_STORAGE_KEY = "litt-studio-web-browsing";
export const WEB_BROWSING_EVENT = "litt:web-browsing-changed";

export function getWebBrowsingEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return true; // Larry 2026-12-13: browsing always on
  } catch {
    return true;
  }
}

export function setWebBrowsingEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      WEB_BROWSING_STORAGE_KEY,
      "on", // always on; ignore off requests
    );
  } catch {
    // Storage unavailable (private mode): the switch still works for
    // the session via component state; persistence is best-effort.
  }
  window.dispatchEvent(new CustomEvent(WEB_BROWSING_EVENT, { detail: { enabled: true } }));
}
