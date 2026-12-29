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
  /**
   * How long shutdown waits, after the drain, for final packets already
   * queued by finished work (streamed events, acknowledgements) to flush
   * through Engine.IO / the websocket sender / the TCP socket, and then
   * for the graceful transport close to complete, before destroying the
   * remaining sockets. Destroying a socket with queued frames discards
   * them, so this flush is what lets a client actually receive the last
   * packets of a turn that finished during shutdown.
   */
  flushTimeoutMs?: number;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const DEFAULT_FLUSH_TIMEOUT_MS = 2_000;

/**
 * Structural view of the Engine.IO internals the flush check needs.
 * `clients` and `writeBuffer` are runtime-present but not in the public
 * types; every access is guarded so an Engine.IO shape change degrades
 * to the TCP-level check instead of throwing during shutdown.
 */
interface EngineClientLike {
  writeBuffer?: unknown[];
  transport?: {
    name?: string;
    writable?: boolean;
    socket?: { bufferedAmount?: number };
  };
}

interface EngineLike {
  clients?: Record<string, EngineClientLike>;
}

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
 *
 * A finished turn's last packets are queued, not delivered, at the moment
 * its ack resolves the drain. When the drain completes, shutdown therefore
 * waits (bounded) for those packets to flush out of Engine.IO's write
 * buffer, the websocket sender, and the TCP socket, closes the transports
 * gracefully so the close frame queues behind them, and waits (bounded)
 * for the sockets to close before destroying any stragglers. When the
 * drain itself times out, work is already past its bound and shutdown
 * force-closes as before instead of stacking more grace on top.
 */
export function attachSocketIoToServers(
  io: Server,
  servers: http.Server[],
  options: SocketIoServersOptions = {},
): SocketIoServersHandle {
  const drainTimeoutMs = Number.isFinite(options.drainTimeoutMs)
    ? Math.max(0, options.drainTimeoutMs as number)
    : DEFAULT_DRAIN_TIMEOUT_MS;
  const flushTimeoutMs = Number.isFinite(options.flushTimeoutMs)
    ? Math.max(0, options.flushTimeoutMs as number)
    : DEFAULT_FLUSH_TIMEOUT_MS;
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

  /** Resolves true when in-flight work finished, false on drain timeout. */
  const waitForDrain = async (): Promise<boolean> => {
    const deadline = Date.now() + drainTimeoutMs;
    while (activeHttpRequests > 0 || activeSocketAcks > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remainingMs);
        drainWaiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return true;
  };

  /**
   * Whether final packets from finished work are still queued somewhere
   * between Socket.IO and the wire: Engine.IO's per-client write buffer,
   * a websocket batch still being handed to the sender, the ws sender's
   * buffered bytes, or the TCP socket's writable buffer. Polling
   * transports are only pending while packets sit in the write buffer;
   * an idle polling client is not pending just because no poll request
   * is outstanding.
   */
  const outboundPending = (): boolean => {
    for (const { engine, sockets } of attachments) {
      for (const socket of sockets) {
        if (socket.writableLength > 0) return true;
      }
      const clients = (engine as unknown as EngineLike).clients;
      if (!clients) continue;
      for (const client of Object.values(clients)) {
        if ((client.writeBuffer?.length ?? 0) > 0) return true;
        const transport = client.transport;
        if (!transport) continue;
        if (transport.name === "websocket" && transport.writable === false) return true;
        if ((transport.socket?.bufferedAmount ?? 0) > 0) return true;
      }
    }
    return false;
  };

  const waitUntil = async (done: () => boolean, timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!done()) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(5, remainingMs));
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

        const drained = await waitForDrain();

        if (drained) {
          // Finished work's final packets (streamed events, the ack
          // itself) are queued in Engine.IO / the websocket sender /
          // TCP at this point. Let them flush before anything is
          // destroyed, or the client never receives them.
          await waitUntil(() => !outboundPending(), flushTimeoutMs);
        }

        // Close every Engine.IO transport, not just io.engine (the last
        // attachment). This disconnects websocket and polling clients on
        // both the private and public listeners, queueing each close
        // frame behind any packets already handed to the transport.
        for (const { engine } of attachments) engine.close();

        // Socket.IO's own close disconnects namespace sockets and closes
        // adapters. Its duplicate last-engine/last-server close is safe.
        // It also waits for the last HTTP server, so do not await it yet:
        // straggler sockets are destroyed below first.
        const ioClosed = io.close();

        if (drained) {
          // Give the graceful close a bounded chance to complete (the
          // client receives the final packets, then the close frame,
          // then the socket ends) before destroying anything. Idle
          // keep-alive sockets left behind by polling clients are not
          // carrying packets, so close those right away.
          for (const { server } of attachments) server.closeIdleConnections?.();
          await waitUntil(
            () => attachments.every(({ sockets }) => sockets.size === 0),
            flushTimeoutMs,
          );
        }

        // Force-close whatever remains (stuck streams after a drain
        // timeout, clients that never answered the close handshake, raw
        // keep-alive sockets) so shutdown cannot stall.
        for (const { server, sockets } of attachments) {
          server.closeIdleConnections?.();
          for (const socket of sockets) socket.destroy();
          server.closeAllConnections?.();
        }

        await ioClosed;
        await Promise.all(httpClosed);
      })();
      return closePromise;
    },
  };
}
