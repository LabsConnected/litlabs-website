/**
 * DNS pin for the LiTT Bridge Agent on hosts whose local network filter
 * breaks TLS application data and WebSocket frames on loopback/tailnet
 * paths (observed 2026-11-30: Charter Security Suite fsnifdrv — local
 * TLS handshakes complete but responses never arrive; WS upgrades
 * succeed but frames are dropped).
 *
 * The staging funnel (tailscale funnel :10000 -> relay :4300) terminates
 * TLS at the Tailscale edge, so the agent must egress via the PUBLIC
 * funnel ingress IPs rather than its own tailnet address. This module is
 * loaded via NODE_OPTIONS=--require and rewrites dns.lookup() for the
 * funnel hostname to the public ingress addresses resolved over DoH.
 *
 * No secrets; safe to commit. Disable by unsetting NODE_OPTIONS.
 */
"use strict";

const dns = require("node:dns");

const FUNNEL_HOST = "litreeceo.tail04f279.ts.net";
const origLookup = dns.lookup;
let pinnedPromise = null;

async function funnelAddresses() {
  if (!pinnedPromise) {
    pinnedPromise = (async () => {
      try {
        const res = await fetch(
          `https://dns.google/resolve?name=${FUNNEL_HOST}&type=A`,
          { signal: AbortSignal.timeout(5000) },
        );
        const json = await res.json();
        const ips = (json.Answer ?? [])
          .filter((a) => a.type === 1 && typeof a.data === "string")
          .map((a) => a.data);
        return ips.length ? ips : null;
      } catch {
        return null;
      }
    })();
  }
  return pinnedPromise;
}

dns.lookup = function lookup(hostname, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  if (hostname !== FUNNEL_HOST) {
    return origLookup.call(dns, hostname, options, callback);
  }
  const opts = typeof options === "number" ? { family: options } : options ?? {};
  void funnelAddresses()
    .then((ips) => {
      if (!ips) return origLookup.call(dns, hostname, opts, callback);
      const toEntry = (address) => ({
        address,
        family: address.includes(":") ? 6 : 4,
      });
      if (opts.all) {
        callback(null, ips.map(toEntry));
      } else {
        const first = toEntry(ips[0]);
        callback(null, first.address, first.family);
      }
    })
    .catch((err) => callback(err));
};
