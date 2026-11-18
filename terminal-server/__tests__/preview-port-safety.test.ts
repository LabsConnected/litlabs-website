/**
 * Regression tests for preview port safety:
 *  - allocateFreePort must skip ports ANSWERED on loopback even when a
 *    bind probe would pass (Windows `:::port` dual-stack squatters).
 *  - probeHealth must not call a foreign 200 "healthy" — runtime
 *    identity is verified against framework markers.
 *  - A port with no listener must never report healthy.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "http";
import { useTrustedLocalEnv } from "./helpers/trusted-local-env";
import {
  allocateFreePort,
  isPortReachable,
  previewIdentityMatches,
  probeHealth,
} from "../preview/PreviewManager";

useTrustedLocalEnv();

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
});

function listen(server: Server, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("no addr"));
      resolve(addr.port);
    });
  });
}

describe("isPortReachable", () => {
  it("detects a listener on 127.0.0.1 and reports closed ports free", async () => {
    const squatter = createServer((_req, res) => res.end("ok"));
    const port = await listen(squatter, "127.0.0.1");
    servers.push(squatter);

    await expect(isPortReachable(port, "127.0.0.1")).resolves.toBe(true);
    // A port nothing listens on must not be reachable.
    const closed = createServer();
    const closedPort = await new Promise<number>((resolve, reject) => {
      closed.once("error", reject);
      closed.listen(0, "127.0.0.1", () => {
        const a = closed.address();
        if (!a || typeof a === "string") return reject(new Error("no addr"));
        resolve(a.port);
      });
    });
    await new Promise<void>((r) => closed.close(() => r()));
    await expect(isPortReachable(closedPort, "127.0.0.1")).resolves.toBe(false);
  });
});

describe("allocateFreePort — squatter detection", () => {
  it("skips a port that answers on 127.0.0.1 even if bind would succeed", async () => {
    const squatter = createServer((_req, res) => res.end("ok"));
    const occupied = await listen(squatter, "127.0.0.1");
    servers.push(squatter);

    const allocated = await allocateFreePort({ start: occupied, end: occupied + 8 });
    expect(allocated).not.toBe(occupied);
    expect(allocated).toBeGreaterThanOrEqual(occupied);
    expect(allocated).toBeLessThanOrEqual(occupied + 8);
  });

  it("skips a dual-stack IPv6-any squatter that answers IPv4 loopback", async () => {
    // `server.listen(port, "::")` mirrors the real-world failure: the
    // bind probe on 127.0.0.1 can pass while the listener still receives
    // the proxy's IPv4 traffic.
    const squatter = createServer((_req, res) => res.end("ok"));
    let occupied: number;
    try {
      occupied = await listen(squatter, "::");
    } catch {
      // IPv6 unavailable on this host — nothing to test.
      return;
    }
    servers.push(squatter);

    // Sanity: the squatter really does answer on IPv4 loopback.
    if (!(await isPortReachable(occupied, "127.0.0.1"))) return;

    const allocated = await allocateFreePort({ start: occupied, end: occupied + 8 });
    expect(allocated).not.toBe(occupied);
  });
});

describe("probeHealth — runtime identity", () => {
  it("does not call a foreign 'ok' responder healthy for a nextjs preview", async () => {
    const squatter = createServer((_req, res) => {
      res.setHeader("content-type", "text/plain");
      res.end("ok");
    });
    const port = await listen(squatter, "127.0.0.1");
    servers.push(squatter);

    const result = await probeHealth(port, 1500, "nextjs");
    expect(result.healthy).toBe(false);
    expect(result.foreignRuntime).toBe(true);
  });

  it("accepts a responder carrying Next.js identity markers", async () => {
    const app = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.setHeader("x-powered-by", "Next.js");
      res.end("<html><body>self.__next_f.push([1])</body></html>");
    });
    const port = await listen(app, "127.0.0.1");
    servers.push(app);

    const result = await probeHealth(port, 3000, "nextjs");
    expect(result.healthy).toBe(true);
    expect(result.foreignRuntime).toBe(false);
  });

  it("still accepts a bare 200 when no framework identity is expected", async () => {
    const squatter = createServer((_req, res) => res.end("ok"));
    const port = await listen(squatter, "127.0.0.1");
    servers.push(squatter);

    const result = await probeHealth(port, 3000);
    expect(result.healthy).toBe(true);
  });

  it("never reports healthy on a port with no listener (startup failure)", async () => {
    // Bind then immediately close to obtain a port nothing owns.
    const probe = createServer();
    const port = await listen(probe, "127.0.0.1");
    await new Promise<void>((r) => probe.close(() => r()));

    const result = await probeHealth(port, 1200, "nextjs");
    expect(result.healthy).toBe(false);
    expect(result.foreignRuntime).toBe(false);
  });
});

describe("previewIdentityMatches", () => {
  const headers = (h: Record<string, string>) => new Headers(h);

  it("rejects generic bodies for nextjs and accepts real markers", () => {
    expect(previewIdentityMatches("nextjs", headers({}), "ok")).toBe(false);
    expect(previewIdentityMatches("nextjs", headers({}), "<script>self.__next_f.push([])</script>")).toBe(true);
    expect(previewIdentityMatches("nextjs", headers({ "x-powered-by": "Next.js" }), "anything")).toBe(true);
  });

  it("rejects generic bodies for vite", () => {
    expect(previewIdentityMatches("vite", headers({}), "ok")).toBe(false);
    expect(previewIdentityMatches("vite", headers({}), '<script src="/@vite/client"></script>')).toBe(true);
  });

  it("fails open only for frameworks without a fingerprint", () => {
    expect(previewIdentityMatches("node", headers({}), "ok")).toBe(true);
    expect(previewIdentityMatches("unknown", headers({}), "ok")).toBe(true);
    expect(previewIdentityMatches(undefined, headers({}), "ok")).toBe(true);
  });
});
