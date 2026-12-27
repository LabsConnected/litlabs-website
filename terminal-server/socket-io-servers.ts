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

/**
 * Attach one Socket.IO server to every HTTP listener and retain every
 * Engine.IO transport created by those attachments.
 *
 * Socket.IO only remembers the most recent attachment in `io.engine` and
 * `io.httpServer`. Calling `io.close()` after attaching a second listener
 * therefore closes that public listener while leaving private-listener
 * clients connected; the private HTTP server then stalls in `close()`.
 * Capturing each engine as it is created lets shutdown close all of them.
 */
export function attachSocketIoToServers(
  io: Server,
  servers: http.Server[],
): SocketIoServersHandle {
  const attachments: SocketIoAttachment[] = servers.map((server) => {
    const sockets = new Set<Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });

    io.attach(server);
    return { server, engine: io.engine, sockets };
  });

  let closePromise: Promise<void> | null = null;

  return {
    close() {
      closePromise ??= (async () => {
        // Start closing every HTTP listener before awaiting Socket.IO.
        // io.close() also tries to close the last attached HTTP server;
        // destroying tracked sockets first prevents either that call or a
        // raw keep-alive connection from stalling shutdown.
        const httpClosed = attachments.map(({ server, sockets }) =>
          new Promise<void>((resolve) => {
            if (!server.listening) {
              resolve();
              return;
            }
            server.close(() => resolve());
            server.closeIdleConnections?.();
            for (const socket of sockets) socket.destroy();
            server.closeAllConnections?.();
          }),
        );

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
