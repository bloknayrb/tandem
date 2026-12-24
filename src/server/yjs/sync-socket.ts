/**
 * The WebSocket listener the editor syncs over.
 *
 * `@hocuspocus/server` 4 splits the document server (`Hocuspocus`) from its
 * listener (`Server`). Tandem uses only the first and listens itself, because
 * `Server` runs on crossws, which carries a compiled-in copy of `ws` that
 * neither `npm audit` nor our `ws` override can see, and awaits a hook between
 * Node's `upgrade` event and the handshake with no error listener on the
 * socket. The listener is shaped like `events/wake-socket.ts`.
 *
 * What is ours to keep, because `Hocuspocus` alone does none of it: the
 * loopback bind, the Origin check at the handshake, the frame cap, pings, and
 * closing the socket when its document's connection closes.
 */

import http, { type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Hocuspocus } from "@hocuspocus/server";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { CTRL_ROOM } from "../../shared/constants.js";
import { isLoopback } from "../auth/middleware.js";

/** Never the MCP bind-host setting: collaboration traffic stays on this computer. */
const BIND_HOST = "127.0.0.1";

/**
 * Hocuspocus closes a socket that sends no message for 60 s. Browsers answer a
 * ping themselves, so this keeps a quiet client attached and ages out a dead one.
 */
export const PING_INTERVAL_MS = 30_000;

/** Longer than any id `docIdFromPath` makes (23 characters). */
const MAX_ROOM_NAME_LENGTH = 64;
const DOCUMENT_ROOM = /^[A-Za-z0-9-]*-[A-Za-z0-9]+$/;

/** What the Hocuspocus hooks may do to the socket a request came in on. */
export class SyncPeer {
  /** Whether a document is being served, so a pong counts as activity. */
  serving = false;
  /** Whether its token was refused, after which nothing it sends is read. */
  refused = false;

  constructor(private readonly ws: WebSocket) {}

  /**
   * Fixed code and reason: `ws` throws on a reason over 123 bytes, and one
   * caller is a library callback where a throw is an unhandled rejection. The
   * client reconnects and syncs again.
   */
  close(): void {
    this.ws.close(4205, "Reset Connection");
  }
}

/** The per-connection context every hook receives. */
export interface SyncContext {
  peer: SyncPeer;
}

/**
 * The room a frame is addressed to, or `null` when it is not one Tandem has.
 *
 * Runs before Hocuspocus sees the frame, and so before the peer has
 * authenticated: Hocuspocus keys plain objects by this string and writes it
 * raw into its own warnings. A frame starts with the name's byte length as a
 * varint, which is one byte for anything this short.
 * A `name\0session` address is refused too; Tandem's client never sends one.
 */
export function roomOfFrame(data: Uint8Array): string | null {
  const length = data[0];
  if (length === undefined || length > MAX_ROOM_NAME_LENGTH) return null;
  const room = Buffer.from(data.subarray(1, 1 + length)).toString("latin1");
  return room === CTRL_ROOM || DOCUMENT_ROOM.test(room) ? room : null;
}

/** One view over a message, whichever form `ws` delivered it in. */
function bytesOf(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const buffer = Array.isArray(data) ? Buffer.concat(data) : data;
  // A plain view, not the Buffer: `Buffer.slice` shares memory where
  // `Uint8Array.slice` copies.
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

export interface SyncSocketOptions {
  hocuspocus: Hocuspocus<SyncContext>;
  port: number;
  maxPayload: number;
  /** Throws when the Origin may not connect. */
  assertOrigin(origin: string | undefined): void;
  onSocketError(err: Error): void;
}

export interface SyncSocket {
  readonly httpServer: http.Server;
  readonly webSocketServer: WebSocketServer;
  destroy(): Promise<void>;
}

/** Listen for the editor. Rejects with Node's listen error when the bind fails. */
export async function startSyncSocket(options: SyncSocketOptions): Promise<SyncSocket> {
  const { hocuspocus, port, maxPayload, assertOrigin, onSocketError } = options;
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain", Connection: "close" });
    res.end("Tandem's editor connects here over WebSocket.\n");
  });

  function mayConnect(req: IncomingMessage): boolean {
    if (!isLoopback(req.socket.remoteAddress)) return false;
    try {
      assertOrigin(req.headers.origin);
      return true;
    } catch {
      return false; // logged by assertOrigin
    }
  }

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!mayConnect(req)) {
      // Node removes its own error listener before `upgrade`, and an unhandled
      // ECONNRESET would end the process (see `events/wake-socket.ts`).
      socket.on("error", () => {});
      if (socket.writable) socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, req));
  });

  // Every listener is attached before this returns, so no frame is missed.
  function serve(ws: WebSocket, req: IncomingMessage): void {
    ws.on("error", onSocketError);
    const peer = new SyncPeer(ws);
    // Only the Origin travels on, for the hooks' own check.
    const request = new Request(`http://${BIND_HOST}/`, {
      headers: { origin: req.headers.origin ?? "" },
    });
    const connection = hocuspocus.handleConnection(ws, request, { peer });
    // Hocuspocus 4 only sends the provider a message here and leaves the socket
    // open. The provider then reads "connected" while nothing it sends is kept,
    // until its own 30 s silence check. One document per socket, so close it.
    connection.onClose(() => peer.close());

    ws.on("message", (raw, isBinary) => {
      if (peer.refused) return;
      const data = bytesOf(raw);
      if (!isBinary || roomOfFrame(data) === null) {
        ws.close(1008, "Unknown room");
        return;
      }
      connection.handleMessage(data);
    });
    // Not while no document is served: a peer whose load failed must still go
    // idle and be closed, or it would stay connected and unsynced.
    ws.on("pong", () => {
      if (peer.serving) connection.touch();
    });
    ws.on("close", (code, reason) => {
      connection.handleClose({ code, reason: reason.toString() });
    });
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen({ port, host: BIND_HOST }, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  httpServer.on("error", (err: Error) => {
    console.error(`[Tandem] Hocuspocus httpServer error: ${err.message}`);
  });

  const pings = setInterval(() => {
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.ping();
  }, PING_INTERVAL_MS);
  pings.unref();

  return {
    httpServer,
    webSocketServer: wss,
    async destroy() {
      clearInterval(pings);
      const stopped = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await hocuspocus.destroy();
      // Refused and unauthenticated sockets hold no document, so Hocuspocus
      // does not close them, and the http server waits for every socket.
      for (const ws of wss.clients) ws.terminate();
      httpServer.closeAllConnections();
      await stopped;
    },
  };
}
