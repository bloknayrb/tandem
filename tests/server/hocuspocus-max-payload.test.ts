/**
 * Hocuspocus inbound frame cap (#1822 item 2).
 *
 * Without a cap `ws` keeps its 100 MiB default: an UNAUTHENTICATED peer's 90 MiB frame moved the process
 * RSS from 179 MB to 331 MB. Hocuspocus always binds 127.0.0.1, so this is
 * loopback-only — the cap is a resource bound, not a network control.
 *
 * Two behavioural specs, and no assertion on the constant's arithmetic: a number
 * pinned against its own derivation guards nothing these two do not.
 *
 * MEMORY — spec (b) sends one frame of MAX_SYNC_PAYLOAD_BYTES + 1 (~64 MiB) and
 * the buffer is transiently allocated on the client side, so the worker peaks
 * around 130 MB while it runs. Both frame specs carry a 60s timeout for the
 * same reason.
 *
 * TEARDOWN: terminate every ws client first, so a ~64 MB send is not left
 * running, then `await instance.destroy()`.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  type HocuspocusServer,
  MAX_SYNC_PAYLOAD_BYTES,
  startHocuspocus,
} from "../../src/server/yjs/provider.js";
import { allocPort } from "../helpers/alloc-port.js";

let instance: HocuspocusServer | null = null;
let port = 0;
const clients: WebSocket[] = [];

afterEach(async () => {
  for (const ws of clients.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // Already closed — nothing to do.
    }
  }
  if (instance) {
    await instance.destroy();
    instance = null;
  }
});

async function start(): Promise<void> {
  port = await allocPort();
  instance = await startHocuspocus(port);
}

/**
 * The handshake is refused without an allowed Origin.
 */
function connect(): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/max-payload-spec`, {
    origin: `http://127.0.0.1:${port}`,
  });
  clients.push(ws);
  return ws;
}

describe("#1822 item 2 — Hocuspocus caps inbound WebSocket frames", () => {
  it("(a) the live WebSocketServer carries maxPayload === MAX_SYNC_PAYLOAD_BYTES", {
    timeout: 60_000,
  }, async () => {
    await start();
    expect(instance?.webSocketServer.options.maxPayload).toBe(MAX_SYNC_PAYLOAD_BYTES);
  });

  it("(b) an over-cap frame is closed with code 1009, and SAYS SO", {
    timeout: 60_000,
  }, async () => {
    await start();
    // The server-side half runs in this process, so the operator log is
    // observable here. `logOversizedFrame`'s own unit specs live in
    // `provider.test.ts`; this is what pins the WIRING.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = connect();
    const closeCode = await new Promise<number>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("close", (code: number) => resolve(code));
      ws.once("open", () => {
        ws.send(Buffer.alloc(MAX_SYNC_PAYLOAD_BYTES + 1));
      });
    });
    // Exactly 1009 (Message Too Big). Never loosen this to "the socket
    // closed": an origin rejection, an auth failure and a crash all close the
    // socket too, and only 1009 says the frame cap is what did it.
    expect(closeCode).toBe(1009);
    const lines = errors.mock.calls.flat().join("\n");
    errors.mockRestore();
    // Without this line the shipped symptom is a provider that reconnects,
    // re-sends the identical frame and never converges, with nothing in the
    // log to say why.
    expect(lines).toContain(String(MAX_SYNC_PAYLOAD_BYTES));
  });
});
