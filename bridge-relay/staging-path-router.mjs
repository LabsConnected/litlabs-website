/**
 * Staging-only path router for the WAN acceptance test.
 *
 * Sits between the Tailscale funnel (:10000) and the two staging
 * services. Tailscale serve strips mount paths, which breaks the
 * relay's /d/<fp> and /agent routes — this router preserves paths and
 * splits traffic by prefix instead:
 *
 *   /agent, /agent/*, /d, /d/*, /health*  -> relay  (127.0.0.1:4300)
 *   everything else                        -> Studio (127.0.0.1:3100)
 *
 * Segment-aware matching: /agent-chat and /demo stay on Studio.
 * WebSocket upgrades are proxied for both upstreams.
 *
 * Env:
 *   STAGING_ROUTER_PORT   listen port (default 4400)
 *   STAGING_RELAY_PORT    relay upstream (default 4300)
 *   STAGING_STUDIO_PORT   Studio upstream (default 3100)
 */

import http from "node:http";
import httpProxy from "http-proxy";

const ROUTER_PORT = Number(process.env.STAGING_ROUTER_PORT ?? 4400);
const RELAY_PORT = Number(process.env.STAGING_RELAY_PORT ?? 4300);
const STUDIO_PORT = Number(process.env.STAGING_STUDIO_PORT ?? 3100);

const toRelay = httpProxy.createProxyServer({
  target: `http://127.0.0.1:${RELAY_PORT}`,
  ws: true,
  changeOrigin: false,
});
const toStudio = httpProxy.createProxyServer({
  target: `http://127.0.0.1:${STUDIO_PORT}`,
  ws: true,
  changeOrigin: false,
});

function isRelayPath(pathname) {
  return (
    pathname === "/agent" ||
    pathname.startsWith("/agent/") ||
    pathname === "/d" ||
    pathname.startsWith("/d/") ||
    pathname === "/health" ||
    pathname.startsWith("/health/")
  );
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://router.local").pathname;
  (isRelayPath(pathname) ? toRelay : toStudio).web(req, res);
});

server.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url ?? "/", "http://router.local").pathname;
  (isRelayPath(pathname) ? toRelay : toStudio).ws(req, socket, head);
});

function proxyError(name) {
  return (err, req, res) => {
    const path = req?.url ?? "";
    console.error(`[router] ${name} upstream error for ${path}:`, err.message);
    // res may be an http.ServerResponse OR a raw net.Socket (WS upgrade).
    if (res && typeof res.writeHead === "function") {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("bad gateway");
      }
    } else if (res && typeof res.destroy === "function") {
      res.destroy();
    }
  };
}
toRelay.on("error", proxyError("relay"));
toStudio.on("error", proxyError("studio"));

server.on("clientError", (err, socket) => {
  console.error("[router] client error:", err.message);
  socket.destroy();
});

server.listen(ROUTER_PORT, "127.0.0.1", () => {
  console.log(
    `[staging-router] listening on http://127.0.0.1:${ROUTER_PORT} ` +
      `(relay :${RELAY_PORT} for /agent /d /health, studio :${STUDIO_PORT} otherwise)`,
  );
});
