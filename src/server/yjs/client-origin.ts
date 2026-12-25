import type { ConnectionTransactionOrigin } from "@hocuspocus/server";

/**
 * Which client connection a Yjs transaction came from.
 *
 * `@hocuspocus/server` 4 applies a client's update with a fresh
 * `{ source: "connection", connection }` object as the transaction origin; 2.x
 * passed the `Connection` itself. The shape is read HERE and nowhere else: the
 * readers (the chat and reply undos, the mode provenance) fail silently when
 * it changes, because an unrecognised origin just looks like a server write.
 * `tests/server/client-origin.test.ts` checks this against a real connection
 * and fails if another file under `src/server` reads a `socketId`.
 *
 * Only the 4.x shape is accepted. Accepting the old one too would keep a test
 * fake with the old shape green after the library had moved on.
 */

/** The connection behind a client's write, or `null` for any other origin. */
export function clientConnectionOf(
  origin: unknown,
): ConnectionTransactionOrigin["connection"] | null {
  if (typeof origin !== "object" || origin === null) return null;
  const { source, connection } = origin as Partial<ConnectionTransactionOrigin>;
  return source === "connection" && typeof connection?.socketId === "string" ? connection : null;
}
