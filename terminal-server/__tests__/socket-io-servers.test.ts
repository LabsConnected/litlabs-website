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

  it("drains an in-flight HTTP chat response before destroying sockets", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const app = (_req: http.IncomingMessage, res: http.ServerResponse) => {
      markStarted();
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first\n");
      setTimeout(() => res.end("done\n"), 100);
    };
    const server = http.createServer(app);
    const io = new Server();
    const handle = attachSocketIoToServers(io, [server], { drainTimeoutMs: 1_000 });
    const port = await listen(server);

    const response = new Promise<string>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/chat" }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.once("end", () => resolve(body));
        res.once("error", reject);
      }).once("error", reject);
    });
    await started;
    const closing = handle.close();

    await expect(response).resolves.toBe("first\ndone\n");
    await closing;
    expect(server.listening).toBe(false);
  });

  it("drains an in-flight Socket.IO chat acknowledgement", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    const io = new Server();
    io.on("connection", (socket) => {
      socket.on("litt:chat", (_payload: unknown, ack: (value: string) => void) => {
        setTimeout(() => ack("complete"), 100);
      });
    });
    const handle = attachSocketIoToServers(io, [server], { drainTimeoutMs: 1_000 });
    const port = await listen(server);
    const client = await connect(port, ["websocket"]);

    const acknowledgement = client.emitWithAck("litt:chat", { turnId: "t1", message: "hi" });
    const clientDisconnected = disconnected(client);
    // Let the packet reach the handler before shutdown starts.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const closing = handle.close();

    await expect(acknowledgement).resolves.toBe("complete");
    await closing;
    await Promise.race([
      clientDisconnected,
      new Promise((_, reject) => setTimeout(() => reject(new Error("client did not disconnect")), 1_000)),
    ]);
    expect(client.connected).toBe(false);
  });

  it("flushes final websocket packets before destroying sockets", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    const io = new Server();
    const chunk = "x".repeat(256 * 1024);
    const chunkCount = 32;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    io.on("connection", (socket) => {
      socket.on("litt:chat", (_payload: unknown, ack: (value: string) => void) => {
        markStarted();
        // Give shutdown a chance to begin, then emit the turn's final
        // streamed packets immediately before the ack. Those packets are
        // still queued in the websocket sender when the ack resolves the
        // drain; destroying the TCP socket right away would drop them.
        setTimeout(() => {
          for (let i = 0; i < chunkCount; i += 1) socket.emit("litt:event", chunk);
          ack("complete");
        }, 50);
      });
    });
    const handle = attachSocketIoToServers(io, [server], { drainTimeoutMs: 5_000 });
    const port = await listen(server);
    const client = await connect(port, ["websocket"]);

    let received = 0;
    client.on("litt:event", (data: string) => { received += data.length; });
    const acknowledgement = client.emitWithAck("litt:chat", { turnId: "t1", message: "hi" });
    const clientDisconnected = disconnected(client);
    await started;
    const closing = handle.close();

    await expect(acknowledgement).resolves.toBe("complete");
    await closing;
    await clientDisconnected;
    expect(received).toBe(chunk.length * chunkCount);
    expect(client.connected).toBe(false);
  });

  it("bounds drain when an HTTP response never finishes", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const server = http.createServer((_req, res) => {
      markStarted();
      res.writeHead(200);
      res.write("partial");
      // Deliberately never end: shutdown must force-close after its bound.
    });
    const io = new Server();
    const handle = attachSocketIoToServers(io, [server], { drainTimeoutMs: 50 });
    const port = await listen(server);
    const request = http.get({ host: "127.0.0.1", port, path: "/api/chat" }, (res) => res.resume());
    request.once("error", () => {});
    await started;

    const startedAt = Date.now();
    await handle.close();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(server.listening).toBe(false);
  });
});
