import { WebSocket } from "ws";

/**
 * A `ws` client with an Origin the editor's connection accepts, for
 * `HocuspocusProvider`'s `WebSocketPolyfill` (which passes only the URL).
 */
export class LoopbackOriginWebSocket extends WebSocket {
  constructor(url: string | URL) {
    super(url, [], { headers: { Origin: "http://127.0.0.1" } });
  }
}
