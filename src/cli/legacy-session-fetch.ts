import { loopbackFetch } from "../shared/loopback-fetch.js";

/** Headers SDK v2's client transport derives from a message's body. */
const BODY_DERIVED_HEADERS = ["mcp-protocol-version", "mcp-method", "mcp-name"];

/**
 * The stdio bridge's upstream `fetch` (#1505).
 *
 * The bridge forwards its host's messages on a session opened with
 * `initialize`. SDK v2 also reads each request it sends: one whose `_meta`
 * names a protocol version gets that version as a header, and the server
 * refuses the request because the session is on another one. SDK v1 sent no
 * such headers, so they are dropped here and the message goes through as is.
 *
 * Never through an environment proxy for a `127.0.0.1` / `[::1]` URL (#2422).
 */
export const legacySessionFetch: typeof fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  for (const name of BODY_DERIVED_HEADERS) headers.delete(name);
  return loopbackFetch(input, { ...init, headers });
};
