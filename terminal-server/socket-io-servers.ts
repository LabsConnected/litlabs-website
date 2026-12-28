import type http from "node:http";
import type { Socket } from "node:net";
import type { Server } from "socket.io";

interface SocketIoAttachment {
  server: http.Server;
  engine: Server["engine"];
  sockets: Set<Socket>;
}

export interface SocketIoServersHandle {
  close(): Promise<void>;
}

export interface SocketIoServersOptions {
  /**
   * How long shutdown waits for already-started HTTP responses and
   * acknowledgement-bearing Socket.IO events (including litt:chat) to
   * finish before force-closing their sockets. Bounded so a stuck stream
   * cannot hold the process open indefinitely.
   */
  drainTimeoutMs?: number;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Attach one Socket.IO server to every HTTP listener and retain every
 * Engine.IO transport created by those attachments.
 *
 * Socket.IO only remembers the most recent attachment in `io.engine` and
 * `io.httpServer`. Calling `io.close()` after attaching a second listener
 * therefore closes that public listener while leaving private-listener
 * clients connected; the private HTTP server then stalls in `close()`.
 * Capturing each engine as it is created lets shutdown close all of them.
 *
 * Shutdown is graceful first: listeners stop accepting new work, idle
 * keep-alive sockets close, and in-flight HTTP responses plus Socket.IO
 * events carrying an acknowledgement are given a bounded window to finish.
 * Only after that drain (or its timeout) are remaining sockets destroyed.
 * Socket.IO polling requests are transport, not application work, so they
 * do not hold the drain open.
 */
export function attachSocketIoToServers(
  io: Server,
  servers: http.Server[],
  options: SocketIoServersOptions = {},
): SocketIoServersHandle {
  const drainTimeoutMs = Number.isFinite(options.drainTimeoutMs)
    ? Math.max(0, options.drainTimeoutMs as number)
    : DEFAULT_DRAIN_TIMEOUT_MS;
  const socketIoPath = io.path().endsWith("/") ? io.path() : `${io.path()}/`;

  let closing = false;
  let activeHttpRequests = 0;
  let activeSocketAcks = 0;
  const drainWaiters = new Set<() => void>();
  const notifyDrainWaiters = () => {
    for (const resolve of drainWaiters) resolve();
    drainWaiters.clear();
  };

  const attachments: SocketIoAttachment[] = servers.map((server) => {
    const sockets = new Set<Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("request", (req, res) => {
      const pathname = (req.url ?? "").split("?", 1)[0];
      if (pathname === socketIoPath.slice(0, -1) || pathname.startsWith(socketIoPath)) {
        return;
      }
      activeHttpRequests += 1;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        activeHttpRequests -= 1;
        notifyDrainWaiters();
      };
      res.once("finish", finish);
      res.once("close", finish);
    });

    io.attach(server);
    return { server, engine: io.engine, sockets };
  });

  // Track acknowledgement-bearing events so an async chat turn that has
  // already started can finish (and deliver its ack) during shutdown.
  // Events without an ack expose no completion signal to wait on.
  io.use((socket, next) => {
    const pendingAckFinishers = new Set<() => void>();
    socket.once("disconnect", () => {
      for (const finish of pendingAckFinishers) finish();
    });
    socket.use((packet, nextPacket) => {
      const ackIndex = packet.length - 1;
      const ack = packet[ackIndex];
      if (closing) {
        // Stop accepting new socket work once shutdown begins; answer
        // ack-bearing callers instead of leaving them hanging.
        if (typeof ack === "function") {
          (ack as (value: unknown) => void)({ error: "server shutting down" });
        }
        return;
      }
      if (typeof ack !== "function") {
        nextPacket();
        return;
      }
      activeSocketAcks += 1;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        pendingAckFinishers.delete(finish);
        activeSocketAcks -= 1;
        notifyDrainWaiters();
      };
      pendingAckFinishers.add(finish);
      packet[ackIndex] = (...args: unknown[]) => {
        try {
          (ack as (...values: unknown[]) => void)(...args);
        } finally {
          finish();
        }
      };
      nextPacket();
    });
    next();
  });

  const waitForDrain = async (): Promise<void> => {
    const deadline = Date.now() + drainTimeoutMs;
    while (activeHttpRequests > 0 || activeSocketAcks > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remainingMs);
        drainWaiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  let closePromise: Promise<void> | null = null;

  return {
    close() {
      closePromise ??= (async () => {
        closing = true;

        // Stop accepting new connections and drop idle keep-alive
        // sockets, but do not destroy sockets carrying in-flight work yet.
        const httpClosed = attachments.map(({ server }) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
            server.closeIdleConnections?.();
          }),
        );

        await waitForDrain();

        // Drain finished or timed out: now force-close whatever remains
        // (stuck streams, Socket.IO polling/websocket transports, raw
        // keep-alive sockets) so shutdown cannot stall.
        for (const { server, sockets } of attachments) {
          server.closeIdleConnections?.();
          for (const socket of sockets) socket.destroy();
          server.closeAllConnections?.();
        }

        // Close every Engine.IO transport, not just io.engine (the last
        // attachment). This disconnects websocket and polling clients on
        // both the private and public listeners.
        for (const { engine } of attachments) engine.close();

        // Socket.IO's own close disconnects namespace sockets and closes
        // adapters. Its duplicate last-engine/last-server close is safe.
        await io.close();
        await Promise.all(httpClosed);
      })();
      return closePromise;
    },
  };
}
