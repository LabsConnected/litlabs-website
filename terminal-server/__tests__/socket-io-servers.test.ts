import http from "node:http";
import { Server } from "socket.io";
import { io as createClient, type Socket } from "socket.io-client";
import { describe, expect, it } from "vitest";
import { attachSocketIoToServers } from "../socket-io-servers";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing address");
      resolve(address.port);
    });
  });
}

function connect(port: number, transports: string[]): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createClient(`http://127.0.0.1:${port}`, {
      transports,
      forceNew: true,
      reconnection: false,
    });
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

function disconnected(socket: Socket): Promise<void> {
  if (!socket.connected) return Promise.resolve();
  return new Promise((resolve) => socket.once("disconnect", () => resolve()));
}

describe("attachSocketIoToServers", () => {
  it("closes transports and HTTP sockets on both private and public listeners", async () => {
    const app = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end("ok");
    const privateServer = http.createServer(app);
    const publicServer = http.createServer(app);
    const io = new Server({ pingInterval: 1_000, pingTimeout: 5_000 });
    const handle = attachSocketIoToServers(io, [privateServer, publicServer]);

    const [privatePort, publicPort] = await Promise.all([
      listen(privateServer),
      listen(publicServer),
    ]);
    const privateClient = await connect(privatePort, ["websocket"]);
    const publicClient = await connect(publicPort, ["polling"]);

    // A raw keep-alive HTTP socket on each listener must not stall shutdown.
    const agent = new http.Agent({ keepAlive: true });
    await Promise.all([privatePort, publicPort].map((port) => new Promise<void>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/health", agent }, (res) => {
        res.resume();
        res.once("end", resolve);
      }).once("error", reject);
    })));

    const clientsDisconnected = Promise.all([
      disconnected(privateClient),
      disconnected(publicClient),
    ]);
    await Promise.race([
      handle.close(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown stalled")), 2_000)),
    ]);
    await clientsDisconnected;

    expect(privateClient.connected).toBe(false);
    expect(publicClient.connected).toBe(false);
    expect(privateServer.listening).toBe(false);
    expect(publicServer.listening).toBe(false);

    // Signal handlers can race; a second close is a no-op success.
    await handle.close();
    agent.destroy();
  });
});
