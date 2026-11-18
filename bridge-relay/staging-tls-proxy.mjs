/**
 * Staging-only TLS terminator for the bridge relay.
 *
 * Listens HTTPS/WSS on STAGING_TLS_PORT and forwards plain HTTP/WS to
 * the relay on 127.0.0.1:STAGING_RELAY_PORT. Used to validate the
 * wss:// agent path and https:// API path end-to-end before a real
 * certificate is provisioned. NOT for production — production TLS is
 * terminated by the platform LB/reverse proxy.
 *
 * Env:
 *   STAGING_TLS_PORT        listen port (default 4443)
 *   STAGING_TLS_CERT        PEM certificate path (required)
 *   STAGING_TLS_KEY         PEM private key path (required)
 *   STAGING_RELAY_PORT      upstream relay port (default 4300)
 */

import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";

const TLS_PORT = Number(process.env.STAGING_TLS_PORT ?? 4443);
const RELAY_PORT = Number(process.env.STAGING_RELAY_PORT ?? 4300);
const CERT = process.env.STAGING_TLS_CERT ?? "";
const KEY = process.env.STAGING_TLS_KEY ?? "";

if (!CERT || !KEY) {
  console.error("STAGING_TLS_CERT and STAGING_TLS_KEY are required");
  process.exit(2);
}

const upstream = http.request;
const agent = new http.Agent({ keepAlive: true });

const server = https.createServer(
  { cert: readFileSync(CERT), key: readFileSync(KEY) },
  (req, res) => {
    const proxy = upstream(
      {
        host: "127.0.0.1",
        port: RELAY_PORT,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `127.0.0.1:${RELAY_PORT}` },
        agent,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    proxy.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(proxy);
  },
);

server.on("upgrade", (req, socket, head) => {
  const proxy = upstream({
    host: "127.0.0.1",
    port: RELAY_PORT,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: `127.0.0.1:${RELAY_PORT}` },
  });
  proxy.on("upgrade", (upRes, upSocket, upHead) => {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\n` +
        Object.entries(upRes.headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n") +
        "\r\n\r\n",
    );
    if (upHead?.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
  });
  proxy.on("response", (upRes) => {
    socket.end(`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n\r\n`);
    upRes.resume();
  });
  proxy.on("error", () => socket.destroy());
  proxy.end();
});

server.listen(TLS_PORT, "127.0.0.1", () => {
  console.log(`[staging-tls] https://127.0.0.1:${TLS_PORT} -> http://127.0.0.1:${RELAY_PORT}`);
});
