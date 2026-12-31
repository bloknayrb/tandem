/**
 * What the stdio bridge reads out of, and answers to, single JSON-RPC messages.
 * Pure: the bridge's state and its transports live in `mcp-stdio.ts`.
 */

import { randomUUID } from "node:crypto";
import type { JSONRPCMessage } from "@modelcontextprotocol/server";
import { AI_REFUSAL_RECONNECT_HINT, LICENSE_REQUIRED } from "../shared/license-copy.js";

/** What a session that started while Tandem was down is told; it never gets the server's instructions. */
export function serverDownMessage(kind: "unreachable" | "unhealthy"): string {
  const cause =
    kind === "unreachable"
      ? "Tandem server not running. Start the desktop app or run `tandem start`."
      : "Tandem server unhealthy (check host logs).";
  return (
    `${cause} Until it is back, don't change a document the user has open in Tandem another way ` +
    "unless they ask."
  );
}

/**
 * The JSON-RPC `error` object of a licence refusal, or `undefined`. Keyed ONLY
 * on the wire payload's `data.error === "LICENSE_REQUIRED"`: this bundle has no
 * licence `define` and must never import the server's licence modules.
 */
export function licenseRefusalError(msg: JSONRPCMessage): JsonRpcErrorObject | undefined {
  const error = (msg as { error?: unknown }).error;
  if (error === null || typeof error !== "object") return undefined;
  const data = (error as { data?: unknown }).data;
  if (data === null || typeof data !== "object") return undefined;
  return (data as { error?: unknown }).error === LICENSE_REQUIRED
    ? (error as JsonRpcErrorObject)
    : undefined;
}

/** `error` with the server's `initialize`-only reconnect hint removed. */
export function withoutReconnectHint(error: JsonRpcErrorObject): JsonRpcErrorObject {
  const suffix = ` ${AI_REFUSAL_RECONNECT_HINT}`;
  return error.message.endsWith(suffix)
    ? { ...error, message: error.message.slice(0, -suffix.length) }
    : error;
}

/** A JSON-RPC error object as the upstream sent it. */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * Read the upstream's identity out of an `initialize` response, or `undefined`
 * when the message carries no `result` at all (i.e. it is a JSON-RPC error).
 *
 * One reader for both the original handshake and the replayed one, so the two
 * cannot drift on what "the same server" means — which is the entire basis of
 * the fail-closed check on reconnect.
 */
export function readHandshakeIdentity(
  msg: JSONRPCMessage,
): { protocolVersion: string | undefined; serverName: string; serverVersion: string } | undefined {
  const result = (msg as { result?: { protocolVersion?: unknown; serverInfo?: unknown } }).result;
  if (result === undefined) return undefined;
  return {
    protocolVersion:
      typeof result.protocolVersion === "string" ? result.protocolVersion : undefined,
    serverName: describeServerName(result.serverInfo),
    serverVersion: describeServerVersion(result.serverInfo),
  };
}

/**
 * Private id for the replayed handshake. Prefixed for greppability in logs,
 * and because the prefix — not the currently-awaited id — is what
 * `isReplayId()` matches on.
 */
const REPLAY_ID_PREFIX = "__tandem_reinit_";

export function makeReplayId(): string {
  return `${REPLAY_ID_PREFIX}${randomUUID()}`;
}

/**
 * True for any id this bridge minted for a replayed handshake, including one
 * whose reconnect already gave up on it.
 *
 * Matching the *prefix* rather than the id currently being awaited is
 * load-bearing. When the replay deadline fires, the failed transport stays
 * installed as `http` (closing it would fire `onclose` → `shutdown(1)`), so a
 * server whose event loop was merely wedged — a large document import, the exact
 * case the deadline exists for — can answer that POST seconds later, after
 * `pendingReplayId` has been nulled. An id-equality check would let that
 * response take the ordinary path and be written to stdout, where the host SDK
 * reports `Received a response for an unknown message ID`. The id is ours; it
 * must never reach the client, whether or not anyone is still waiting for it.
 */
export function isReplayId(id: string | number | undefined): boolean {
  return typeof id === "string" && id.startsWith(REPLAY_ID_PREFIX);
}

/**
 * Render `serverInfo.name` for identity comparison across a reconnect. Any
 * shape that isn't a `{name: string}` object collapses to a sentinel, so a
 * server that omits it cannot accidentally compare equal to one that supplies
 * it.
 *
 * The version is deliberately NOT part of this: a normal Tandem upgrade
 * changes `serverInfo.version` and used to read as "somebody else grabbed the
 * port", breaking Claude Desktop until the user restarted it (#1759). The
 * version is logged and adopted, never compared.
 *
 * The sentinel does collide with itself: two *different* servers that both
 * omit `serverInfo` compare equal here, and nothing else discriminates them
 * (`protocolVersion` is adopted on change, not compared — see the header).
 * That is the correct trade — `serverInfo` is REQUIRED by the MCP spec, so a
 * server omitting it is already non-conforming, and the alternative (fail
 * every reconnect against such a server) would break a working setup to defend
 * against a scenario that needs an attacker who can already bind the loopback
 * port.
 */
export function describeServerName(info: unknown): string {
  const i = info as { name?: unknown } | null | undefined;
  if (!i || typeof i.name !== "string") return "<unknown>";
  return i.name;
}

/** Same shape over `serverInfo.version`. Logged on change, never compared. */
export function describeServerVersion(info: unknown): string {
  const i = info as { version?: unknown } | null | undefined;
  if (!i || typeof i.version !== "string") return "<unknown>";
  return i.version;
}

const pickRpcId = (m: { id?: unknown; method?: unknown }, wantMethod: boolean) =>
  (typeof m.method === "string") === wantMethod &&
  (typeof m.id === "string" || typeof m.id === "number")
    ? m.id
    : undefined;

export const getRequestId = (msg: JSONRPCMessage) =>
  pickRpcId(msg as { id?: unknown; method?: unknown }, true);
export const getResponseId = (msg: JSONRPCMessage) =>
  pickRpcId(msg as { id?: unknown; method?: unknown }, false);

/**
 * The bridge's own answer to a request that needs no session, or undefined for
 * one that must go to the server.
 *
 * `server/discover` is the 2026-07-28 era probe. "Method not found" is what
 * sends a client on to `initialize`, and it is true today because `/mcp` serves
 * only the older era. **When `/mcp` learns the newer one (#1505), this answer
 * must go**: nothing fails if it stays, clients on the bridge just never see it.
 */
export function preSessionAnswer(
  msg: JSONRPCMessage,
): { error: JsonRpcErrorObject } | { result: Record<string, never> } | undefined {
  const method = (msg as { method?: unknown }).method;
  if (method === "server/discover") {
    return { error: { code: -32601, message: "Method not found" } };
  }
  if (method === "ping") return { result: {} };
  return undefined;
}
