/**
 * Tandem mcp-stdio subcommand — stdio ↔ Streamable HTTP JSON-RPC proxy.
 *
 * Claude Desktop's plugin loader bridges stdio MCP servers into sandboxed
 * sessions but not HTTP MCP servers, so plugin-cached stdio entries that
 * forward to the local HTTP MCP endpoint are the only supported way to
 * surface tandem_* tools into those sessions.
 *
 * Raw message forwarding: no handler registrations, no per-method logic.
 * Any message the upstream emits (tool results, notifications, future
 * methods we haven't heard of) reaches the stdio client unchanged.
 *
 * Error surfacing (issue #336): the stdio transport is started before
 * preflight and http.start(), and early messages are buffered until the
 * upstream is ready. If the upstream never becomes ready — or dies mid-
 * session — every in-flight request ID is answered with a synthesized
 * `-32000` JSON-RPC error instead of a silent stdio close. Plugin hosts
 * surface `-32000` as actionable; a silent close is what produces "tools
 * never appear in Cowork" with nothing diagnosable in the logs.
 *
 * Re-initialize on a stale upstream session. The HTTP server answers a
 * request whose `Mcp-Session-Id` it no longer holds with `404 -32001`, and
 * ADR-045 chose that status *specifically* so the client would re-handshake;
 * the MCP spec makes it a client MUST. This proxy is the only component that
 * sees it. It used to have no reconnection logic at all, on the theory that
 * the plugin loader respawns us on the next tool call — true for Claude Code,
 * **false for Claude Desktop**, which keeps this child alive all day. So the
 * 404 became an opaque `-32000` and Tandem's tools stayed broken until the
 * user quit and reopened the app.
 *
 * Recovery has to replay a handshake this proxy never owned, because raw
 * forwarding means it holds no protocol state: the client's `initialize` and
 * `notifications/initialized` are captured in flight, then replayed against a
 * freshly-constructed transport under a private `__tandem_reinit_<uuid>` id
 * whose response is swallowed rather than forwarded. The server *name* must
 * match what the original handshake negotiated, or the reconnect fails closed
 * — otherwise a different process that grabbed the port would inherit the
 * client's trust. A changed server *version* is a normal Tandem upgrade, and a
 * changed `protocolVersion` is the same upgrade seen through the server's
 * bundled SDK (it answers `SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ?
 * requested : LATEST`, so an SDK bump can move it for the same client
 * `initialize`): both are adopted and logged, never compared (#1759).
 *
 * Failure is soft: pending requests get their `-32000`, the queue is cleared,
 * and one capped-exponential retry is armed. We do NOT exit — killing a
 * Claude Desktop child nothing will respawn is the regression this exists to
 * prevent. `shutdown(1)` keeps only two triggers: stdio death and upstream
 * `onclose`. A failed startup preflight retries in the background instead
 * (#1805).
 *
 * A request the bridge answers itself after forwarding it is cancelled
 * upstream (#2358, ADR-054 as amended 2026-11-23). Every path that answers a
 * forwarded request on the server's behalf — the request timer, a session
 * swap, a failed send, the answers synthesized on a failed re-initialize, a
 * licence refusal or shutdown — sends `notifications/cancelled` for that id to
 * the session it was POSTed on, so a write the client was told failed cannot
 * still run from the server's queue. Best-effort and silent on stdout: a
 * cancellation that cannot be delivered is logged to stderr and nothing else.
 */

import { randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { applyAcpHandleHeader } from "../shared/acp/contract.js";
import {
  CLAUDE_SESSION_HEADER,
  redirectConsoleToStderr,
  resolveAuthTokenCandidate,
  resolveClaudeSessionId,
  resolveTandemUrl,
  TANDEM_CLIENT_ID_HEADER,
  VALID_TOKEN_RE,
} from "../shared/cli-runtime.js";
import {
  DEFAULT_MCP_PORT,
  LAN_BIND_ENABLED,
  STDIO_BRIDGE_REQUEST_TIMEOUT_MS,
} from "../shared/constants.js";
import { AI_REFUSAL_RECONNECT_HINT, LICENSE_REQUIRED } from "../shared/license-copy.js";
import { loopbackFetch } from "../shared/loopback-fetch.js";
import { OWNER_HANDLE_HEADER, ownerHandleForUpstream } from "../shared/owner-handle.js";
import { probeTandemServer } from "./preflight.js";

redirectConsoleToStderr();

// After preflight or http.start() fails we wait ~1.5s for any already-in-
// flight `initialize` from the plugin loader to land on stdin and receive
// a -32000 reply. Sizing covers stdin-read lag between preflight resolution
// and first message arrival — independent of preflight's own fetch timeout.
// Exported because the preflight specs straddle this deadline.
export const PREFLIGHT_GRACE_MS = 1500;

// Per-request timeout. Node's setTimeout uses a 32-bit signed integer
// internally — values above this constant are silently clamped to 1ms,
// which would make every request immediately synthesize -32000.
const MAX_TIMEOUT_MS = 2_147_483_647; // 2^31 - 1

export function parseTimeoutMs(
  raw: string | undefined,
  name = "TANDEM_REQUEST_TIMEOUT_MS",
  fallback = STDIO_BRIDGE_REQUEST_TIMEOUT_MS,
): number {
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_TIMEOUT_MS) {
      return parsed;
    }
    // Note: parseInt("3e4", 10) returns 3 (stops at 'e'), which passes validation.
    // Scientific notation lands here only when the leading integer is invalid.
    process.stderr.write(
      `[tandem mcp-stdio] ${name} must be a positive integer ≤ ${MAX_TIMEOUT_MS}; ignoring "${raw}", using ${fallback}ms default\n`,
    );
  }
  return fallback;
}

const STDIO_REQUEST_TIMEOUT_MS = parseTimeoutMs(process.env.TANDEM_REQUEST_TIMEOUT_MS);

/**
 * How long the replayed `initialize` may take before the reconnect gives up.
 *
 * A deadline is mandatory, not defensive. Without one, a server whose event
 * loop is wedged (a large `.docx` import, say) accepts the POST and never
 * answers, leaving the reconnect latched forever: every later request queues
 * and times out, and the bridge never recovers even after the server returns.
 * That is strictly worse than the bug being fixed. It also covers a response
 * whose `id` is `null` — a JSON-RPC error — which is not the replay id, gets
 * forwarded downstream by the raw-proxy contract, and would otherwise leave
 * the await hanging.
 *
 * Derived from the request timeout so tests can shrink both at once, capped so
 * a 30-minute `TANDEM_REQUEST_TIMEOUT_MS` cannot wedge a reconnect.
 */
const REPLAY_DEADLINE_MS = Math.min(STDIO_REQUEST_TIMEOUT_MS, 15_000);

/**
 * How long a synthesizing shutdown waits for the cancellations it just sent
 * (`cancelUpstream`) before closing. Short, and inside shutdown's 2 s hard exit.
 */
const CANCEL_FLUSH_MS = 500;

/** Reconnect backoff ladder: 1s, doubling, capped. */
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/**
 * Retry cadence while the server refuses Tandem's AI because it is unlicensed
 * (#1521): fixed at the ladder's cap, so a licence activated in the app is
 * picked up within 30 s. One small POST per retry; latched requests are
 * answered locally in between, so nothing pulls the retry forward.
 *
 * `TANDEM_LICENSE_RETRY_MS` is a test seam only — the bridge runs as a child
 * process in its tests, where a 30 s wait per case is not affordable. Floored
 * at 1 s, so a mistyped value cannot turn the retry into a hot loop of POSTs.
 */
const LICENSE_RETRY_FLOOR_MS = 1_000;
const LICENSE_RETRY_MS = Math.max(
  LICENSE_RETRY_FLOOR_MS,
  parseTimeoutMs(process.env.TANDEM_LICENSE_RETRY_MS, "TANDEM_LICENSE_RETRY_MS", BACKOFF_MAX_MS),
);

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

/** Thrown inside `runReconnect` when the replayed handshake was licence-refused. */
class LicenseRefusedReplay extends Error {
  constructor() {
    super("upstream refused re-initialize: Tandem is unlicensed");
    this.name = "LicenseRefusedReplay";
  }
}

/**
 * A session that stayed up longer than this is treated as healthy-then-reaped
 * — reconnect immediately and reset the ladder. Anything shorter escalates,
 * which is what keeps a server that mints-then-immediately-404s from driving a
 * hot loop.
 */
const SESSION_STABLE_MS = 60_000;

/**
 * Cap on messages held during a reconnect. Sized for the sub-second window a
 * reconnect actually takes; overflow still answers `-32000` rather than
 * dropping silently.
 */
const RECONNECT_QUEUE_CAP = 64;

/** JSON-RPC error code the server uses for an unknown `Mcp-Session-Id`. */
const SESSION_NOT_FOUND_CODE = -32001;

/**
 * Did this `send()` rejection come from a 404?
 *
 * Structural (`err.code === 404`), not `instanceof StreamableHTTPError` — that
 * needs a deep import into the SDK's dist and reads false across a duplicated
 * SDK copy, silently, which is the failure class this guard exists for.
 *
 * `.code` is NOT always an HTTP status: the SDK also throws
 * `StreamableHTTPError(-1, "Unexpected content type: …")`. Compare to 404
 * exactly, never `>= 400`.
 */
export function isStaleSessionError(err: unknown): boolean {
  return err instanceof Error && (err as { code?: unknown }).code === 404;
}

/**
 * Did that 404 actually carry `-32001 Session not found`?
 *
 * The SDK embeds the response body in the message (`Error POSTing to
 * endpoint: ${text}`), so the body is readable from the rejection. This gates
 * **replay only** — a bare 404 still triggers a reconnect. Splitting the two
 * decisions is what stops any upstream 404 (a reverse proxy, a different app
 * that grabbed the port, a squatter) from getting a mutating tool call
 * re-executed against it. A miss degrades that one call to `-32000`, which is
 * already the fallback for a request that was already dispatched.
 */
export function carriedSessionNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const marker = "Error POSTing to endpoint: ";
  const at = err.message.indexOf(marker);
  if (at === -1) return false;
  try {
    const parsed: unknown = JSON.parse(err.message.slice(at + marker.length));
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    return entries.some(
      (entry) =>
        (entry as { error?: { code?: unknown } } | null)?.error?.code === SESSION_NOT_FOUND_CODE,
    );
  } catch {
    return false;
  }
}

/**
 * Has the server→client SSE stream terminally failed?
 *
 * Four distinct strings travel this path in the SDK:
 *   1. `Failed to open SSE stream: …`        — the GET itself was refused
 *   2. `SSE stream disconnected: …`          — mid-stream, SDK will retry
 *   3. `Failed to reconnect SSE stream: …`   — a retry failed, more scheduled
 *   4. `Maximum reconnection attempts (N) exceeded.` — terminal
 *
 * Only 1 and 4 match. 2 and 3 are covered by the SDK's own two retries and
 * also fire during an ordinary server restart while it is still down, so
 * reconnecting on them means racing a server that is not back yet. 4 fires
 * exactly once per outage and is the primary trigger.
 *
 * 1 is kept for the very first GET, launched from `send()`'s 202 branch, which
 * schedules no retries at all — so 4 can never arrive for it. Note it is NOT
 * exclusive to that first GET: `_startOrAuthSse` calls `onerror` *and* rethrows
 * (`client/streamableHttp.js:110-112`), so every scheduled retry that gets a
 * non-ok response emits 1 before 3 wraps it. That just means the bridge
 * reconnects one attempt earlier than the ~2.5s the "4 is primary" reasoning
 * implies, and the `reconnectPending || reconnecting` latch dedupes the rest.
 * It is benign in both shapes that produce it: a 404 on the GET means the
 * session really is gone, and a 5xx means an unhealthy server the backoff
 * already paces. A genuinely *down* server throws a fetch `TypeError` and
 * matches neither predicate.
 */
export function isSseStreamLostError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes("Maximum reconnection attempts (") ||
    err.message.includes("Failed to open SSE stream:")
  );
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
 * server whose event loop was merely wedged — a large `.docx` import, the exact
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

/**
 * The whole reconnect-pacing decision, in one pure function.
 *
 * `lastSessionLifetimeMs` is how long the session that just died had been up,
 * or 0 when none was ever established. Longer than `SESSION_STABLE_MS` means
 * "healthy session, then reaped" — reconnect with no delay (latency is the
 * entire point of the fix) and reset the ladder. Everything else escalates
 * toward the cap.
 *
 * This is a backoff, not a budget: it never *refuses* a reconnect, so the
 * bridge still heals whenever the server comes back, however many restarts it
 * took. A budget would go permanently inert after a handful of `dev:server`
 * saves.
 */
export function nextBackoffMs(
  current: number,
  lastSessionLifetimeMs: number,
): { delayMs: number; nextMs: number } {
  if (lastSessionLifetimeMs > SESSION_STABLE_MS) {
    return { delayMs: 0, nextMs: BACKOFF_INITIAL_MS };
  }
  return { delayMs: current, nextMs: Math.min(current * 2, BACKOFF_MAX_MS) };
}

// Last-gasp handlers for truly unexpected crashes: write one diagnostic to
// stderr before exit. Installed at module load; process.once bounds each
// handler to a single fire. No -32000 synthesis here because pendingRequests
// lives inside runMcpStdio()'s closure.
process.once("uncaughtException", (err: Error) => {
  process.stderr.write(
    `[tandem mcp-stdio] uncaughtException: ${err.message}\n${err.stack ?? ""}\n`,
  );
  process.exit(1);
});
process.once("unhandledRejection", (reason: unknown) => {
  const detail = reason instanceof Error ? reason.message : String(reason);
  process.stderr.write(`[tandem mcp-stdio] unhandledRejection: ${detail}\n`);
  process.exit(1);
});

/**
 * May the bearer token be sent to `baseUrl`? (#2358 PR 2b.)
 *
 * Claude Code's `tandem` entry is now this bridge with the token in its `env`,
 * and the URL it connects to is resolved with `CLAUDE_PLUGIN_OPTION_SERVER_URL`
 * ahead of the entry's own `TANDEM_URL` — so a variable inherited from Claude
 * Code's environment could otherwise carry the token, in plaintext, to another
 * host. While the non-loopback bind ships dark (ADR-056) no Tandem listens
 * anywhere but loopback, so withholding the token there loses nothing. The
 * re-enable revisits this with the bind.
 *
 * This is the same bridge the Claude Code plugin runs, so the rule covers the
 * plugin's entry too (whose `TANDEM_URL` is `http://127.0.0.1:3479`). A
 * plugin user who pointed `server_url` at `localhost` keeps connecting, without
 * the token, which loopback Tandem does not require.
 */
export function tokenMayGoTo(baseUrl: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (LAN_BIND_ENABLED) return true;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  // The two loopback addresses: `127.0.0.1`, Tandem's default bind, and
  // `[::1]`, the other loopback bind `TANDEM_BIND_HOST` accepts — not
  // `localhost` (resolved by whatever the system's resolver says, hosts file
  // included) and not the rest of 127/8, which Tandem never binds.
  // Plain `http:` only: Tandem's MCP server speaks nothing else, and an
  // `https:` URL with no port means 443, not the port checked below.
  if (url.protocol !== "http:") return false;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") return false;
  // And Tandem's MCP port: the default, or the `TANDEM_MCP_PORT` this bridge
  // was started with. Another local process on another port gets no token;
  // a loopback Tandem accepts a request without one, so nothing breaks. What
  // this guards against is a misconfigured URL, not a hostile environment:
  // `TANDEM_MCP_PORT` arrives the same way `CLAUDE_PLUGIN_OPTION_SERVER_URL`
  // does, and whoever sets those could set `NODE_OPTIONS` too. The default
  // port stays allowed after Tandem moves off it, so a URL naming 3479 still
  // sends the token to whatever holds 3479. On a moved port whose
  // `TANDEM_MCP_PORT` does not reach Claude Code's environment, the token is
  // withheld and the bridge prints its "Not sending the auth token" line on
  // every start; that is noise, not a failure, since loopback needs no token.
  const port = url.port === "" ? 80 : Number(url.port);
  const allowed = new Set<number>([DEFAULT_MCP_PORT]);
  const moved = Number.parseInt(env.TANDEM_MCP_PORT ?? "", 10);
  if (Number.isInteger(moved) && moved > 0 && moved < 65536) allowed.add(moved);
  return allowed.has(port);
}

/**
 * Validate the configured auth token if present.
 * Rules (invariant 4):
 * - If not set at all, or if empty/whitespace-only after trim → return null (loopback-only mode).
 * - "Bearer " prefix → exit 1 with "double-prefix" message.
 * - Must match /^[A-Za-z0-9_-]{32,}$/ (no whitespace, no newlines, no Bearer prefix).
 */
export function readAndValidateAuthToken(): string | null {
  const { token, source } = resolveAuthTokenCandidate();
  // Token not set at all, or empty/whitespace-only → loopback-only mode, no auth header, no exit.
  if (token === undefined) return null;
  const trimmed = token.trim();
  if (trimmed === "") return null;

  if (trimmed.startsWith("Bearer ")) {
    process.stderr.write(
      `[tandem mcp-stdio] ${source} is invalid (double-prefix: do not include 'Bearer ' prefix — supply the raw token only)\n`,
    );
    process.exit(1);
  }

  if (!VALID_TOKEN_RE.test(trimmed)) {
    process.stderr.write(
      `[tandem mcp-stdio] ${source} is malformed (must be 32+ URL-safe characters: [A-Za-z0-9_-])\n`,
    );
    process.exit(1);
  }

  return trimmed;
}

export async function runMcpStdio(): Promise<void> {
  const baseUrl = resolveTandemUrl();
  const authToken = readAndValidateAuthToken();

  // Forward the Claude Code session id (when this proxy was spawned by Claude
  // Code) so the HTTP MCP server can correlate tool calls with the session.
  // No-op when not in a Claude Code launch — see resolveClaudeSessionId.
  const sessionId = resolveClaudeSessionId();
  const upstreamHeaders: Record<string, string> = {};
  if (authToken) {
    if (tokenMayGoTo(baseUrl)) {
      upstreamHeaders.Authorization = `Bearer ${authToken}`;
    } else {
      process.stderr.write(
        "[tandem mcp-stdio] Not sending the auth token: the server URL is not Tandem's MCP " +
          "address on this computer (127.0.0.1 or [::1], on its MCP port). A Tandem on this " +
          "computer does not need it.\n",
      );
    }
  }
  if (sessionId !== undefined) upstreamHeaders[CLAUDE_SESSION_HEADER] = sessionId;
  // One id per bridge process, reused by every reconnect through
  // `createUpstream` below, so a server with ownership on keeps this bridge on
  // one owner record (#2358). Unconditional: this bundle reads no flags.
  upstreamHeaders[TANDEM_CLIENT_ID_HEADER] = randomUUID();
  // The owner handle (#2358 PR 3a, design §3.3 route L): read once, here, and
  // presented only to the server whose launcher named it (R2.2). Unconditional:
  // this bundle reads no flags; the launcher writes both handle variables into
  // every run config while ownership is on (every release since the flip). Silent on every outcome: never echoed, never logged, never on
  // stderr (Claude Code captures that into its own logs).
  const ownerHandle = ownerHandleForUpstream(baseUrl, process.env);
  if (ownerHandle !== undefined) upstreamHeaders[OWNER_HANDLE_HEADER] = ownerHandle;
  applyAcpHandleHeader(baseUrl, process.env, upstreamHeaders);

  /**
   * Build an upstream transport. Extracted so a reconnect cannot drift from
   * the original construction (auth header, `X-Claude-Session-Id`,
   * `X-Tandem-Client-Id`, `X-Tandem-Owner-Handle`).
   *
   * No `redirectPolicy` (R2.4): the SDK then follows a redirect only within
   * the same origin, so the handle and the token cannot be carried to another
   * host by a 3xx. A source pin (`mcp-stdio-owner-handle.test.ts`) holds it.
   *
   * Deliberately passes no `sessionId`: the server mints a fresh one, which is
   * the entire point. The SDK never clears `_sessionId` on a 404 — it is set
   * when a response carries the header and cleared only by `terminateSession()`
   * — so a stale id would be re-sent forever. That is why a *new* transport is
   * required rather than restarting this one, which `close()` cannot undo
   * anyway: it aborts the controller without clearing it, so `start()` throws
   * "already started" on a reused instance.
   *
   * `cancelSession` is the one exception, and builds a throwaway transport
   * that is never started or promoted: `cancelUpstream` uses it to POST one
   * `notifications/cancelled` to the session a request was sent on, which may
   * no longer be the live one (a swap after a lost stream leaves the old
   * session open on the server).
   */
  function createUpstream(cancelSession?: string): StreamableHTTPClientTransport {
    return new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: upstreamHeaders },
      ...(cancelSession !== undefined ? { sessionId: cancelSession } : {}),
      // Never through an environment proxy for a `127.0.0.1` / `[::1]` URL (#2422).
      fetch: loopbackFetch,
    });
  }

  let http = createUpstream();
  const stdio = new StdioServerTransport();

  // On upstream failure we synthesize -32000 for every entry; the bridge itself
  // stays alive and retries (#1805). Value is the per-request timeout handle so
  // we can cancel it on response.
  const pendingRequests = new Map<string | number, ReturnType<typeof setTimeout>>();
  /**
   * For a forwarded request with no answer yet: the upstream session it was
   * POSTed on. What `cancelUpstream` reads, and the record that the server may
   * hold the request. Entered at send (never for `initialize`, which the MCP
   * spec forbids cancelling, nor for a send with no session yet, which the
   * server refuses before dispatch); removed when the server answers, when a
   * `404 -32001` proves the request was never dispatched, and when the
   * bridge cancels it. So a request is cancelled at most once.
   */
  const sentOn = new Map<string | number, string>();
  /** Cancellations still in flight; `shutdown` gives them a moment before exiting. */
  const inFlightCancels = new Set<Promise<void>>();
  // Messages arriving before httpReady flips; either drained and forwarded
  // on success, or each request answered with -32000 on preflight/http-start
  // failure.
  const preReadyBuffer: JSONRPCMessage[] = [];
  let shuttingDown = false;
  let httpReady = false;

  // ---- Reconnect state -----------------------------------------------------
  // No setInterval anywhere below: every timer is a one-shot setTimeout, is
  // .unref()'d, and is cleared in a finally or in shutdown().

  /**
   * Bumped on every transport swap. Every `send().catch` captures the
   * generation it was issued under and returns early if a newer transport has
   * since taken over, so a stale rejection cannot trigger a second reconnect
   * or synthesize an error for a request the new transport is still serving.
   */
  let generation = 0;
  /** The client's `initialize`, captured in flight. Last one wins. */
  let handshakeInit: JSONRPCMessage | undefined;
  /** The client's `notifications/initialized`, if it ever sent one. */
  let handshakeInitialized: JSONRPCMessage | undefined;
  let negotiatedProtocolVersion: string | undefined;
  let negotiatedServerName: string | undefined;
  let negotiatedServerVersion: string | undefined;
  /**
   * Set once the preflight's grace window has closed with the upstream still
   * down (#1805): the `-32000` to answer with. While set, arriving requests are
   * answered immediately rather than joining the one-shot `preReadyBuffer` —
   * which is drained only once, at startup, so anything landing after the
   * window would otherwise sit there unanswered for the whole outage and then
   * replay in one burst. Never cleared: once `httpReady` flips, `stdio.onmessage`
   * no longer consults it.
   */
  let preflightSynth: { message: string; detail?: string } | undefined;
  /**
   * The client's `initialize` was answered locally with `-32000` rather than
   * forwarded, so `captureNegotiated` never ran and there is no handshake
   * baseline (#1805). The first reconnect after the upstream returns *is* the
   * first handshake, so it seeds the baseline instead of failing closed.
   */
  let deferredHandshake = false;
  /** Set in the trigger, cleared when the attempt starts. Suppresses duplicate scheduling. */
  let reconnectPending = false;
  /** Set when the attempt begins, cleared in its finally. This is what queueing keys on. */
  let reconnecting = false;
  /** Attempts in the current outage; reset to 0 once a session is re-established. */
  let reconnectAttempts = 0;
  let backoffMs = BACKOFF_INITIAL_MS;
  /**
   * When the current upstream session was established, or 0 if none ever was.
   * This one variable carries the whole pacing decision, so its write sites are
   * the design: set on the original handshake response and after a successful
   * replay, and reset to 0 whenever an attempt fails. That reset is what makes
   * a stale timestamp unconstructible — without it, a failed reconnect left it
   * reading 30 minutes old, every retry re-passed the "was stable" test, and
   * the bridge hammered a down server at roughly one attempt per second.
   */
  let lastSessionOpenedAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let replayDeadline: ReturnType<typeof setTimeout> | undefined;
  /**
   * Scalar, not a set: the single-flight latch means there is never more than
   * one in flight, and a set invites widening this to "swallow everything
   * during the window" — which is exactly what must not happen, since anything
   * else on the fresh transport is legitimate traffic to forward.
   */
  let pendingReplayId: string | null = null;
  let replayResolve: ((msg: JSONRPCMessage) => void) | null = null;
  /** Messages held while a reconnect is in flight, replayed in order afterwards. */
  const reconnectQueue: JSONRPCMessage[] = [];
  /** `${generation}:${id}` for requests already replayed once — exactly-once. */
  const noRetryKeys = new Set<string>();
  /** Latched: an unrecognized 404 body repeats on every call, and one line is the signal. */
  let warnedUnrecognized404 = false;
  /** Latched: "no captured initialize" never clears, so it would repeat forever. */
  let warnedNoHandshake = false;
  /**
   * The upstream's licence refusal (#1521), latched when a replayed handshake
   * was refused because Tandem is unlicensed. While set, every request from
   * the client is answered locally with exactly this error and notifications
   * are dropped; the reconnect retries every `LICENSE_RETRY_MS`. Cleared by a
   * successful replay, and by a replay that fails for any OTHER reason (a
   * restarted server must not be met with stale licence copy).
   */
  let licenseLatch: JsonRpcErrorObject | null = null;

  /**
   * A bridge-synthesized error object. -32000 is the implementation-defined
   * server error range per JSON-RPC 2.0 §5.1 — upstream unavailability is an
   * application-level condition, not a generic Internal Error.
   */
  function bridgeError(message: string, detail?: string): JsonRpcErrorObject {
    return { code: -32000, message, ...(detail !== undefined ? { data: { detail } } : {}) };
  }

  /** Answer `id` with the bridge's own `-32000` error. See `sendUpstreamError`. */
  function sendErrorResponse(id: string | number, message: string, detail?: string): Promise<void> {
    return sendUpstreamError(id, bridgeError(message, detail));
  }

  /**
   * Answer `id` with a JSON-RPC error object — the bridge's own (via
   * `sendErrorResponse`) or an upstream one relayed verbatim (the licence
   * latch, #1521). The ONE writer of synthesized errors, and total.
   */
  async function sendUpstreamError(id: string | number, error: JsonRpcErrorObject): Promise<void> {
    try {
      await stdio.send({ jsonrpc: "2.0", id, error } as JSONRPCMessage);
    } catch (err) {
      // stdio already torn down; log so synth failures during shutdown
      // (e.g., http.onclose racing stdio.onclose) aren't silently dropped —
      // a silent drop here would recreate exactly the failure mode this
      // module exists to prevent.
      const detail = err instanceof Error ? err.message : String(err);
      // Reporting a failure must not itself be able to fail. stderr can EPIPE
      // — most likely exactly here, while the host is tearing the child down,
      // which is when stdio.send() fails in the first place. An escaping throw
      // would propagate out of every `await sendUpstreamError(...)` in
      // `synthesizePending`, and from there into the module's
      // `unhandledRejection` handler, which exits 1. This function's callers
      // treat it as infallible; it has to be.
      try {
        process.stderr.write(
          // Names the code, so a lost licence refusal (-32003) is told apart
          // from the bridge's own outage errors (-32000) in the log.
          `[tandem mcp-stdio] failed to send error ${error.code} for id ${id}: ${detail}\n`,
        );
      } catch {
        // Nowhere left to report to.
      }
    }
  }

  /**
   * Tell the server the bridge has answered `requestId` itself, so a call
   * still waiting in a document's queue does not run later (#2358, ADR-054 as
   * amended 2026-11-23). Every path that answers a forwarded request on the
   * server's behalf calls this. A no-op for a request that was never POSTed
   * on a session, or whose dispatch a `404 -32001` already ruled out.
   *
   * Sent to the session the request went to, on a throwaway transport, never
   * through `http`: after a swap the live transport holds a different session,
   * whose server-side handlers do not know this id. Total: it never throws,
   * never writes stdout, and a failure is one stderr line (an unreachable
   * server has nothing queued to cancel).
   */
  function cancelUpstream(requestId: string | number, reason: string): void {
    const session = sentOn.get(requestId);
    if (session === undefined) return;
    sentOn.delete(requestId);
    const report = (err: unknown) => {
      try {
        process.stderr.write(
          `[tandem mcp-stdio] could not cancel request ${String(requestId)} upstream: ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
      } catch {
        // Nowhere left to report to.
      }
    };
    try {
      const sent = createUpstream(session)
        .send({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId, reason },
        })
        .catch(report);
      inFlightCancels.add(sent);
      void sent.finally(() => inFlightCancels.delete(sent));
    } catch (err) {
      report(err);
    }
  }

  /** Arm (or re-arm) the per-request `-32000` deadline for one request id. */
  function armRequestTimer(requestId: string | number): void {
    // Clear any existing timer for this id (duplicate/retry scenario).
    const existing = pendingRequests.get(requestId);
    if (existing) clearTimeout(existing);

    const timeoutHandle = setTimeout(() => {
      // Atomic: delete returns false if synthesizePending already drained the map.
      if (!pendingRequests.delete(requestId)) return;
      cancelUpstream(requestId, "the Tandem bridge's request timer fired");
      void sendErrorResponse(
        requestId,
        "Tandem HTTP upstream not responding (half-open)",
        `No response after ${STDIO_REQUEST_TIMEOUT_MS}ms`,
      );
    }, STDIO_REQUEST_TIMEOUT_MS);
    pendingRequests.set(requestId, timeoutHandle);
  }

  function forwardToUpstream(msg: JSONRPCMessage): void {
    if (shuttingDown) return;
    const requestId = getRequestId(msg);
    if (requestId !== undefined) {
      armRequestTimer(requestId);
      // Read here, in the same tick as the send below: the SDK sets the header
      // from this same field, and it changes only when a response arrives.
      const session = http.sessionId;
      const method = (msg as { method?: unknown }).method;
      if (session !== undefined && method !== "initialize") sentOn.set(requestId, session);
      else sentOn.delete(requestId);
    }
    const gen = generation;
    http.send(msg).catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      // A newer transport already took over. The rejection itself is expected
      // — the swap aborts whatever was in flight — so it is logged at a
      // different level of alarm than a live-session failure, below.
      if (gen !== generation) {
        answerAbortedBySwap(msg, requestId);
        return;
      }
      process.stderr.write(`[tandem mcp-stdio] upstream send failed: ${detail}\n`);

      if (isStaleSessionError(err)) {
        // Replay is gated more tightly than reconnect. The server emits its
        // 404 in dispatchToSession *before* transport.handleRequest, so a
        // request rejected with -32001 provably had zero side effects and is
        // safe to re-send. A request that was already dispatched when the
        // session died may have executed — replaying `tandem_edit` there would
        // double-mutate the document — so those take the -32000 below.
        const key = `${gen}:${String(requestId)}`;
        const sessionNotFound = carriedSessionNotFound(err);
        // Refused before dispatch, so the server holds nothing to cancel.
        if (sessionNotFound && requestId !== undefined) sentOn.delete(requestId);
        // A 404 whose body we could not recognize is worth one line, because
        // the two things that produce it are the two things hardest to
        // diagnose from the outside: something other than Tandem is answering
        // the port, or the SDK changed the message format this parse depends
        // on (`^1.12.1` is the declared range, so a minor bump can do it). The
        // effect is silent otherwise — every tool call correctly degrades to
        // -32000 instead of being replayed, which looks exactly like the bug
        // this branch was written to fix.
        if (!sessionNotFound && !warnedUnrecognized404) {
          warnedUnrecognized404 = true;
          process.stderr.write(
            `[tandem mcp-stdio] upstream 404 did not carry ${SESSION_NOT_FOUND_CODE}; ` +
              `reconnecting but not replaying requests: ${detail}\n`,
          );
        }
        const canReplay = requestId !== undefined && sessionNotFound && !noRetryKeys.has(key);
        // Trigger first. If it declines — no captured initialize — nothing will
        // ever drain the queue, so the request has to fall through to -32000
        // rather than sit there until its own timer fires.
        const outcome = triggerReconnect(
          canReplay ? "stale session (request queued for replay)" : "stale session",
        );
        if (canReplay && outcome !== "declined") {
          noRetryKeys.add(key);
          // Unshift only for the request that actually started the reconnect:
          // it was issued before anything queued behind it, so it must replay
          // first. A sibling that 404s during the backoff wait goes to the back
          // — unshifting every 404 reverses their order.
          //
          // Deliberately does NOT delete the pendingRequests entry or clear
          // its timer, unlike the unreachable path below. Doing so is the
          // natural way to write this branch, and on its own it would lose the
          // request outright: the drain's `pendingRequests.has(id)` check
          // would read false, skip it as "already answered", and return no
          // response at all. `enqueueForReconnect` re-arms a missing timer as
          // a structural backstop, so it takes removing both to actually lose
          // it — which a mutation test covers.
          enqueueForReconnect(msg, /* front */ outcome === "started");
          return;
        }
      }

      if (requestId !== undefined) {
        const handle = pendingRequests.get(requestId);
        if (handle !== undefined) {
          pendingRequests.delete(requestId);
          clearTimeout(handle);
          // The send can fail after the server already has the request (a
          // connection dropped mid-response), so it is cancelled too.
          cancelUpstream(requestId, "the Tandem bridge could not reach the server");
          void sendErrorResponse(requestId, "Tandem HTTP upstream unreachable", detail);
        }
      }
    });
  }

  /**
   * Answer a request whose in-flight POST was aborted by a transport swap.
   *
   * A.11 accepted that the swap kills in-flight responses; what it did not
   * accept is *how* the client found out. The old transport's `onmessage` is
   * unwired, so no answer can ever arrive for this id — yet without this the
   * request sat in `pendingRequests` until its own timer fired up to 30s later
   * and reported "no response received within Xms", naming a timeout as the
   * cause when the real cause was known the instant the swap happened. That is
   * the most misleading shape available: a wrong diagnosis, delivered slowly.
   */
  function answerAbortedBySwap(msg: JSONRPCMessage, requestId: string | number | undefined): void {
    if (requestId === undefined) return;
    const handle = pendingRequests.get(requestId);
    if (handle === undefined) return;
    // Never race the replay path. A request queued for replay is still in
    // `pendingRequests` by design (deleting it is how the drain loses it), so
    // answering here would double-respond. Today no message can be both queued
    // and holding an older-generation rejection — the 404 branch returns right
    // after enqueueing, and messages queued from stdin were never sent — but
    // that argument lives in two functions, and the scan costs at most 64
    // comparisons on a path that only runs during an outage.
    if (reconnectQueue.includes(msg)) return;
    pendingRequests.delete(requestId);
    clearTimeout(handle);
    process.stderr.write(
      `[tandem mcp-stdio] request ${String(requestId)} cancelled by session swap\n`,
    );
    // The old session can still be open on the server (a swap after a lost
    // stream does not close it), with this request queued in it.
    cancelUpstream(requestId, "the Tandem bridge replaced its upstream session");
    void sendErrorResponse(
      requestId,
      "Tandem HTTP upstream session was replaced while this request was in flight",
    );
  }

  /**
   * Hold a message for replay once the reconnect completes.
   *
   * The per-request timer is armed *before* the overflow check, so a dropped
   * message still receives its `-32000` rather than vanishing.
   */
  function enqueueForReconnect(msg: JSONRPCMessage, front = false): void {
    const requestId = getRequestId(msg);
    if (requestId !== undefined && !pendingRequests.has(requestId)) armRequestTimer(requestId);
    if (reconnectQueue.length >= RECONNECT_QUEUE_CAP) {
      process.stderr.write(
        `[tandem mcp-stdio] reconnect queue full (${RECONNECT_QUEUE_CAP}); dropping message\n`,
      );
      return;
    }
    if (front) reconnectQueue.unshift(msg);
    else reconnectQueue.push(msg);
  }

  /**
   * Replay everything held during the reconnect, in order.
   *
   * Must stay synchronous. `for (const m of q) await forward(m)` reintroduces
   * the stranding hole this queue exists to close, because `stdio.onmessage`
   * arrives on a stdin macrotask and would slip in between iterations while
   * `reconnecting` is still latched.
   */
  function drainReconnectQueue(): void {
    for (const msg of reconnectQueue.splice(0)) {
      const requestId = getRequestId(msg);
      // Its timer already fired (or shutdown synthesized for it) while the
      // reconnect ran. A second response for one id is worse than a late
      // failure, so drop it.
      if (requestId !== undefined && !pendingRequests.has(requestId)) continue;
      forwardToUpstream(msg);
    }
  }

  /**
   * Is this the client's captured `initialize`?
   *
   * One predicate for both sinks that answer a request locally — the buffered
   * synthesis and the `preflightSynth` branch — because two independent
   * conditions on "was the handshake answered locally?" is how they drift, and
   * the one that drifts leaves `runReconnect` throwing `no handshake baseline`
   * in a 30 s loop forever.
   */
  function isCapturedHandshake(msg: JSONRPCMessage): boolean {
    if (handshakeInit === undefined) return false;
    const captured = getRequestId(handshakeInit);
    const id = getRequestId(msg);
    return captured !== undefined && id !== undefined && captured === id;
  }

  async function synthesizeBuffered(message: string, detail?: string): Promise<void> {
    const buffered = preReadyBuffer.splice(0);
    for (const msg of buffered) {
      if (isCapturedHandshake(msg)) deferredHandshake = true;
    }
    const ids = buffered
      .map((msg) => getRequestId(msg))
      .filter((id): id is string | number => id !== undefined);
    for (const id of ids) {
      await sendErrorResponse(id, message, detail);
    }
  }

  /**
   * Answer every pending request — plus `extraIds`, for requests held only in
   * the reconnect queue — with `error`, once each.
   */
  async function synthesizePending(
    error: JsonRpcErrorObject,
    extraIds: ReadonlyArray<string | number> = [],
  ): Promise<void> {
    const ids = [...new Set([...pendingRequests.keys(), ...extraIds])];
    if (ids.length === 0) return;
    // Synchronous before any await: clear all timers + drain map atomically.
    // Timer callbacks that are already queued observe empty map and return early.
    for (const handle of pendingRequests.values()) clearTimeout(handle);
    pendingRequests.clear();
    for (const id of ids) cancelUpstream(id, `the Tandem bridge answered: ${error.message}`);
    await Promise.all(ids.map((id) => sendUpstreamError(id, error)));
  }

  const shutdown = async (
    code = 0,
    synth?: { message: string; detail?: string },
  ): Promise<never> => {
    if (!shuttingDown) {
      shuttingDown = true;
      // Hard deadline: if http.close() or stdio.close() hang (e.g., a half-
      // open upstream holding an SSE GET open), don't let cleanup block the
      // process exit indefinitely. .unref() means this timer doesn't itself
      // keep the event loop alive — fast paths resolve and call process.exit
      // below before the deadline fires; hung paths are forcibly terminated.
      setTimeout(() => process.exit(code), 2_000).unref();
      // Unconditionally drain all pending timers before any await — prevents
      // orphan timers from firing into the half-closed transport during
      // http.close() / stdio.close() awaits. synthesizePending will also
      // drain the map if synth is provided; the clearTimeout calls here are
      // defensive for the synth=undefined path (e.g., clean stdio.onclose).
      for (const handle of pendingRequests.values()) clearTimeout(handle);
      // Reconnect timers too — both are .unref()'d so neither can delay exit,
      // but a retry firing into a half-closed transport during the close()
      // awaits below would write confusing diagnostics for an already-decided
      // shutdown.
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      clearReplayDeadline();
      reconnectQueue.splice(0);
      if (synth) {
        await synthesizeBuffered(synth.message, synth.detail);
        await synthesizePending(bridgeError(synth.message, synth.detail));
        // The cancellations just sent are best-effort, but exiting at once
        // would abort them mid-POST. Bounded well inside the 2 s hard exit.
        if (inFlightCancels.size > 0) {
          await Promise.race([Promise.allSettled([...inFlightCancels]), sleep(CANCEL_FLUSH_MS)]);
        }
      }
      await http.close().catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[tandem mcp-stdio] http.close failed: ${detail}\n`);
      });
      await stdio.close().catch((err: unknown) => {
        const detail = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[tandem mcp-stdio] stdio.close failed: ${detail}\n`);
      });
    }
    process.exit(code);
  };

  // Plugin hosts typically send `initialize` immediately after spawn (MCP
  // lifecycle §initialization). Waiting PREFLIGHT_GRACE_MS lets that request
  // land during the preflight window and receive a -32000 reply — an
  // actionable error, where deferring it instead trades for a host-side hang
  // (#336) and fabricating a handshake is worse still.
  //
  // It does NOT exit any more (#1805): Claude Desktop spawns this bridge once
  // at app start and never respawns a stdio server that exited, so a Desktop
  // that started before Tandem lost the tools for the rest of its run. The
  // preflight retries in the background instead.
  //
  // Guarded on `!httpReady`: BACKOFF_INITIAL_MS (1s) is shorter than
  // PREFLIGHT_GRACE_MS (1.5s), so a recovery on the first retry probe can beat
  // this timer, and it must not synthesize errors for requests already
  // forwarded.
  function deferredSynthesize(synth: { message: string; detail?: string }): void {
    setTimeout(() => {
      if (httpReady) return;
      // Latched here, never when the timer is armed: latching early would
      // empty the grace window, since the probe fails in ~1ms against a dead
      // port. And latched SYNCHRONOUSLY, before the buffered synthesis starts:
      // `synthesizeBuffered` splices the buffer and then awaits one
      // `stdio.send` per entry, and a stdin message arriving inside those
      // awaits would otherwise be pushed into the now-drained one-shot buffer
      // and go unanswered for the whole outage.
      preflightSynth = synth;
      void synthesizeBuffered(synth.message, synth.detail);
    }, PREFLIGHT_GRACE_MS);
  }

  /** Timers here are always `.unref()`d — stdin is what keeps the loop alive. */
  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    });
  }

  /**
   * Probe until the upstream answers, at the reconnect ladder's own backoff.
   *
   * Uncapped on purpose. A budget here would produce a bridge that can never
   * heal, which is the regression this whole module's header forbids.
   */
  async function waitForUpstream(url: string): Promise<void> {
    let delay = BACKOFF_INITIAL_MS;
    for (;;) {
      await sleep(delay);
      const probe = await probeTandemServer({ url });
      if (probe.ok) return;
      // No session has ever existed here, so the lifetime is 0 by definition.
      delay = nextBackoffMs(delay, 0).nextMs;
    }
  }

  /**
   * Record the client's half of the handshake so it can be replayed later.
   * Runs before the `httpReady` check, so a handshake that lands during the
   * preflight window is captured too.
   */
  function captureHandshake(msg: JSONRPCMessage): void {
    const method = (msg as { method?: unknown }).method;
    if (method === "initialize") handshakeInit = msg;
    else if (method === "notifications/initialized") handshakeInitialized = msg;
  }

  /**
   * The ONE writer of the handshake baseline. Every path that seeds or adopts
   * it — the original handshake, the deferred first handshake (#1805), and an
   * upgrade adopted across a reconnect (#1759) — goes through here, so a field
   * added to the baseline later cannot be forgotten on any of them. It writes
   * every field together or none: the `negotiatedProtocolVersion === undefined`
   * check in `runReconnect` reads "no baseline at all" from exactly that.
   */
  function setBaseline(identity: {
    protocolVersion: string;
    serverName: string;
    serverVersion: string;
  }): void {
    negotiatedProtocolVersion = identity.protocolVersion;
    negotiatedServerName = identity.serverName;
    negotiatedServerVersion = identity.serverVersion;
  }

  /** Record the server's half of the original handshake — what a later reconnect must match. */
  function captureNegotiated(msg: JSONRPCMessage): void {
    if (negotiatedProtocolVersion !== undefined) return;
    const identity = readHandshakeIdentity(msg);
    // The client's own `initialize` was refused because Tandem is unlicensed
    // (#1521). It was relayed verbatim, so no baseline exists — the #1805
    // shape: the first replay admitted after activation IS the first
    // handshake, so it seeds the baseline instead of failing closed forever
    // with "no handshake baseline".
    if (identity === undefined) {
      const responseId = getResponseId(msg);
      if (
        handshakeInit !== undefined &&
        responseId !== undefined &&
        responseId === getRequestId(handshakeInit) &&
        licenseRefusalError(msg) !== undefined
      ) {
        if (!deferredHandshake) {
          process.stderr.write(
            "[tandem mcp-stdio] initialize refused by Tandem's license check; " +
              "reconnect from the host after activating\n",
          );
        }
        deferredHandshake = true;
      }
      return;
    }
    if (identity.protocolVersion === undefined) return;
    setBaseline({ ...identity, protocolVersion: identity.protocolVersion });
    lastSessionOpenedAt = Date.now();
  }

  stdio.onmessage = (msg: JSONRPCMessage) => {
    captureHandshake(msg);
    if (!httpReady) {
      // The grace window closed with the upstream still down (#1805). The
      // buffer is a one-shot drained only at startup, so parking anything here
      // now would hang the host for the whole outage; answer immediately
      // instead, dropping id-less notifications as `synthesizeBuffered` does.
      if (preflightSynth) {
        if (isCapturedHandshake(msg)) deferredHandshake = true;
        const id = getRequestId(msg);
        if (id !== undefined) {
          void sendErrorResponse(id, preflightSynth.message, preflightSynth.detail);
        }
        return;
      }
      preReadyBuffer.push(msg);
      return;
    }
    // Ordering: this branch sits AFTER the httpReady check. `httpReady` stays
    // true across a reconnect and must never be reset to false — that would
    // route stdin into the one-shot preReadyBuffer, which is only ever drained
    // once, at startup.
    //
    // Licence latch (#1521) BEFORE the reconnecting check, so latched traffic
    // is answered now rather than queued behind a retry up to 30 s away.
    if (licenseLatch) {
      const id = getRequestId(msg);
      if (id !== undefined) void sendUpstreamError(id, licenseLatch);
      return;
    }
    if (reconnecting) {
      enqueueForReconnect(msg);
      return;
    }
    forwardToUpstream(msg);
  };

  const upstreamMessageHandler = (msg: JSONRPCMessage) => {
    if (shuttingDown) return;
    // Synchronous delete+clear FIRST — before stdio.send — to prevent the
    // per-request timer from firing in the window between response arrival
    // and stdio write completion (which would synthesize a false -32000 for
    // an id that already has a real response in flight).
    const responseId = getResponseId(msg);
    // The replayed handshake's response is ours, not the client's: the client
    // never issued this id and would have no idea what to do with it. Swallow
    // every id carrying our replay prefix — see `isReplayId` for why the test
    // is the prefix and not `pendingReplayId`. Everything else arriving on a
    // fresh transport is legitimate upstream traffic the raw-proxy contract
    // must forward.
    if (isReplayId(responseId)) {
      if (pendingReplayId !== null && responseId === pendingReplayId) {
        replayResolve?.(msg);
      }
      return;
    }
    captureNegotiated(msg);
    if (responseId !== undefined) {
      sentOn.delete(responseId);
      const handle = pendingRequests.get(responseId);
      if (handle !== undefined) {
        clearTimeout(handle);
        pendingRequests.delete(responseId);
      }
    }
    const sendHandler = (err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[tandem mcp-stdio] stdio write failed for id ${responseId ?? "<notification>"}: ${detail}\n`,
      );
      // Map entry already deleted above. Synthesize directly for this id,
      // then tear down — stdio is broken so other pending requests can't
      // be delivered either.
      if (responseId !== undefined) {
        void sendErrorResponse(responseId, "Tandem stdio write failed", detail);
      }
      void shutdown(1, {
        message: "Tandem stdio write failed",
        detail,
      });
    };
    try {
      stdio.send(msg).catch(sendHandler);
    } catch (err) {
      sendHandler(err);
    }
  };

  stdio.onerror = (err) => {
    process.stderr.write(`[tandem mcp-stdio] stdio error: ${err.message}\n${err.stack ?? ""}\n`);
  };

  stdio.onclose = () => {
    void shutdown(0);
  };

  /**
   * Attach our handlers to an upstream transport. Called for the initial one
   * and for every replacement, so the two cannot drift apart.
   */
  function wireUpstream(transport: StreamableHTTPClientTransport, gen: number): void {
    transport.onmessage = upstreamMessageHandler;

    transport.onerror = (err) => {
      const cause = (err as { cause?: unknown }).cause;
      process.stderr.write(
        `[tandem mcp-stdio] http error: ${err.message}\n${err.stack ?? ""}${cause !== undefined ? `\ncause: ${cause}` : ""}\n`,
      );
      if (gen !== generation || shuttingDown) return;
      // Predicate order is load-bearing. A GET that 404s satisfies BOTH
      // predicates (the SDK throws StreamableHTTPError(404, "Failed to open
      // SSE stream: …")), and taking the 404 branch for it would look for a
      // request to replay that does not exist.
      if (isSseStreamLostError(err)) {
        triggerReconnect("SSE stream lost");
        return;
      }
      // A POST 404 also lands here — one 404, two signals. Log only: the
      // send() rejection is authoritative because it carries the message.
    };

    transport.onclose = () => {
      // The SDK fires onclose unconditionally from inside close(), so a
      // reconnect MUST unwire this before closing the old transport or the
      // first swap kills the bridge.
      //
      // The synth branch is defensive for an SDK version that propagates
      // socket-death as onclose. The `shuttingDown` guard prevents double-synth
      // when shutdown() calls http.close() itself.
      if (shuttingDown || gen !== generation) return;
      void shutdown(1, {
        message: "Tandem HTTP upstream closed unexpectedly",
        detail: "upstream connection dropped mid-session",
      });
    };
  }

  wireUpstream(http, generation);

  /**
   * Decide whether to reconnect now or after a backoff, and arm it.
   *
   * Returns early on `reconnectPending || reconnecting` — both, not just the
   * first. One reap produces four to six `onerror` calls over a couple of
   * seconds (a single GET failure alone fires it twice), and a trigger arriving
   * after an attempt has already started would otherwise begin a concurrent
   * reconnect against the transport the first one is still building.
   */
  function triggerReconnect(reason: string): "started" | "already" | "declined" {
    if (shuttingDown) return "declined";
    // A reconnect is already coming — the caller may still queue for it, but it
    // is NOT the request that triggered one, so it queues at the back.
    if (reconnectPending || reconnecting) return "already";
    if (handshakeInit === undefined) {
      // Guessing a handshake is worse than failing one. Without the client's
      // own `initialize` we cannot faithfully re-negotiate capabilities, and a
      // fabricated one would hand the client a session it never agreed to.
      //
      // Latched: this condition never clears on its own — no `initialize` will
      // arrive after the session is already up — so every subsequent tool call
      // would repeat the line for the rest of the process's life. One is the
      // signal; the rest are noise in a log a user may be reading to find it.
      if (!warnedNoHandshake) {
        warnedNoHandshake = true;
        process.stderr.write(
          `[tandem mcp-stdio] upstream session is stale (${reason}) but no client initialize was captured; not re-initializing (further occurrences suppressed)\n`,
        );
      }
      return "declined";
    }
    reconnectPending = true;
    const lifetimeMs = lastSessionOpenedAt === 0 ? 0 : Date.now() - lastSessionOpenedAt;
    const { delayMs, nextMs } = nextBackoffMs(backoffMs, lifetimeMs);
    backoffMs = nextMs;
    if (delayMs === 0) {
      void runReconnect(reason);
      return "started";
    }
    process.stderr.write(
      `[tandem mcp-stdio] upstream session lost (${reason}); re-initializing in ${delayMs}ms\n`,
    );
    armReconnectRetry(delayMs, reason);
    return "started";
  }

  /**
   * Arm the one-shot reconnect retry. Three invariants ride on this and each is
   * silently breakable, so they live here rather than at both call sites: clear
   * any existing handle first, null it from inside the callback, and `.unref()`
   * so it can never hold the process open.
   *
   * Distinct from `armRequestTimer`, which is the per-request `-32000` deadline
   * and unrelated.
   */
  function armReconnectRetry(delayMs: number, reason: string): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      // `runReconnect` returns silently if one is already in flight, which
      // would strand `reconnectPending` at true with no timer left to clear
      // it — the bridge would then decline every future trigger as "already
      // coming" and never reconnect again. Nothing can construct that today
      // (the pending latch makes a concurrent trigger impossible), but the
      // cost of not relying on that argument is one re-arm.
      if (reconnecting) {
        armReconnectRetry(delayMs, reason);
        return;
      }
      void runReconnect(reason);
    }, delayMs);
    retryTimer.unref();
  }

  /**
   * Bound one step of the reconnect with its own `REPLAY_DEADLINE_MS` timer.
   *
   * Every `await` inside `runReconnect` needs this: the SDK's `send()` awaits
   * the POST's response with no timeout, so any of them can hang forever
   * against a wedged server, and a hang leaves `reconnecting` latched with the
   * `finally` never reached — every later message queues and times out, and
   * the bridge never recovers even after the server returns.
   *
   * The loser of the race keeps a reaction (`Promise.race` subscribes to every
   * input), so a late rejection cannot reach the module's `unhandledRejection`
   * handler and exit the process.
   */
  function withReplayDeadline<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`re-initialize timed out after ${REPLAY_DEADLINE_MS}ms (${what})`)),
        REPLAY_DEADLINE_MS,
      );
      timer.unref();
    });
    return Promise.race([work, deadline]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /** Cancel the replay deadline, if one is armed. */
  function clearReplayDeadline(): void {
    if (replayDeadline) {
      clearTimeout(replayDeadline);
      replayDeadline = undefined;
    }
  }

  /**
   * Await the replayed handshake's response under a deadline.
   *
   * `pendingReplayId` is assigned synchronously inside the executor, so it is
   * in place before the caller sends — a response cannot arrive first and be
   * forwarded downstream by mistake.
   */
  function awaitReplayResponse(replayId: string): Promise<JSONRPCMessage> {
    return new Promise<JSONRPCMessage>((resolve, reject) => {
      pendingReplayId = replayId;
      replayResolve = resolve;
      replayDeadline = setTimeout(() => {
        reject(new Error(`re-initialize timed out after ${REPLAY_DEADLINE_MS}ms`));
      }, REPLAY_DEADLINE_MS);
      replayDeadline.unref();
    });
  }

  /**
   * Swap in a fresh upstream transport and replay the handshake onto it.
   *
   * Never throws: a failure is soft (see the catch) because the alternative —
   * exiting — kills a Claude Desktop child that will not be respawned, which
   * is the exact regression this whole change exists to prevent.
   */
  async function runReconnect(reason: string): Promise<void> {
    if (shuttingDown || reconnecting) return;
    const init = handshakeInit;
    if (init === undefined) return;
    reconnectPending = false;
    reconnecting = true;
    const replayId = makeReplayId();
    // While licence-latched (#1521) a retry is a scheduled poll for activation,
    // not an outage attempt: it neither counts nor announces itself every 30 s.
    // The reason was logged once, when the latch was set.
    if (!licenseLatch) reconnectAttempts += 1;

    try {
      const old = http;
      // Announce the attempt on the way IN, not only on the way out. The
      // primary path runs with no scheduling delay, so until this line the
      // whole recovery was silent unless it failed — and the stale session id
      // is the only field that joins this log to the server's own
      // `Reaping idle MCP session <id>`. Diagnosing #1588 took correlating
      // those two files by hand; this is what makes that a grep.
      if (!licenseLatch) {
        process.stderr.write(
          `[tandem mcp-stdio] re-initializing upstream session ` +
            `(attempt ${reconnectAttempts}, reason: ${reason}, ` +
            `stale session ${old.sessionId ?? "<none>"})\n`,
        );
      }
      generation += 1;
      // The SDK's close() calls onclose unconditionally and our onclose is
      // shutdown(1), so closing the old transport must not reach it or the
      // very first reconnect kills the bridge. Two things stop that, and the
      // `generation += 1` above is the effective one — the handlers close over
      // the generation they were wired under and bail when it moves. Unwiring
      // is the belt: it also drops a slow in-flight response or error from a
      // transport nobody is listening to any more. Removing *both* is what
      // reintroduces the bug; a mutation test covers the pair.
      old.onclose = undefined;
      old.onerror = undefined;
      old.onmessage = undefined;
      // Swallowed deliberately — a close failure must not abort the swap, since
      // the fresh transport is the recovery — but not silently. The old socket
      // leaking would show up here first and nowhere else.
      await old.close().catch((closeErr: unknown) => {
        process.stderr.write(
          `[tandem mcp-stdio] closing the stale upstream transport failed (continuing): ` +
            `${closeErr instanceof Error ? closeErr.message : String(closeErr)}\n`,
        );
      });

      const fresh = createUpstream();
      wireUpstream(fresh, generation);
      // Promote BEFORE start() and before the handshake, deliberately. The
      // "defensive" alternative — promote only once the handshake succeeds —
      // leaves `http` pointing at the *closed* old transport on any failure,
      // and every send() on a closed transport rejects with an AbortError that
      // carries no `.code`. Requests issued before the retry timer fires would
      // then never reach the server at all and could not re-trigger a
      // reconnect, where a session-less-but-live transport 404s and does. The
      // retry still eventually rescues either shape, so this is a window, not
      // a cliff — but it is the window a user's next tool call lands in. A
      // test fails if the assignment moves.
      http = fresh;
      await fresh.start();

      const pendingResponse = awaitReplayResponse(replayId);
      const sent = fresh.send({ ...(init as object), id: replayId } as JSONRPCMessage);
      // The deadline has to bound the POST as well as the wait for its answer.
      // A server that accepts the connection and never responds leaves `send`
      // pending forever — awaiting it first would mean the deadline's rejection
      // is never observed and `reconnecting` latches for good, which is the
      // precise failure the deadline exists to prevent.
      //
      // No explicit `.catch` on either input: Promise.race subscribes to every
      // input it is given, so a losing rejection is delivered to the race's own
      // reaction rather than to the module's `unhandledRejection` handler
      // (which would exit 1). `sent` is covered through the `.then` reaction.
      // The deadline-fires-while-the-POST-hangs test asserts the child stays
      // alive, so this is checked rather than assumed.
      const response = await Promise.race([sent.then(() => pendingResponse), pendingResponse]);

      const identity = readHandshakeIdentity(response);
      if (identity === undefined) {
        // #1521: refused because Tandem is unlicensed. Latch the server's own
        // error so the client hears it verbatim, not "session lost".
        const replayed = licenseRefusalError(response);
        if (replayed) {
          // The server appends its reconnect hint to any refused `initialize`,
          // and this replay is one. But the host's own session never failed
          // and the latch heals by itself, so the hint would be wrong advice.
          const refusal = withoutReconnectHint(replayed);
          if (!licenseLatch) {
            process.stderr.write(
              `[tandem mcp-stdio] upstream refused the session: ${refusal.message} ` +
                `(retrying every ${LICENSE_RETRY_MS}ms)\n`,
            );
          }
          licenseLatch = refusal;
          throw new LicenseRefusedReplay();
        }
        throw new Error(
          `upstream rejected re-initialize: ${JSON.stringify((response as { error?: unknown }).error)}`,
        );
      }
      // No baseline to compare against: `handshakeInit` was captured from
      // stdin but the original `initialize` never got a response, so the very
      // first POST of this bridge's life 404'd (server restarted between spawn
      // and first request). Reported separately because the mismatch message
      // below names two versions and reads as "somebody else grabbed the
      // port" — a wrong and alarming diagnosis for what is really "we never
      // learned what to expect". Still fails closed: adopting whatever
      // answered would be exactly the fail-open this check exists to stop.
      // (One clause, not two: `captureNegotiated` writes every field together
      // or none, so `negotiatedServerName` cannot be set on its own.)
      if (negotiatedProtocolVersion === undefined) {
        // Unless the handshake was answered locally because the upstream was
        // down at startup (#1805). Then this replay *is* the first handshake,
        // so it seeds the baseline rather than failing closed — not the
        // fail-open the check guards, which is "we had a session, lost it, and
        // never learned what to expect". With the latch clear it still throws
        // exactly as before.
        if (deferredHandshake && identity.protocolVersion !== undefined) {
          // Through `captureNegotiated` → `setBaseline`, not by assigning the
          // fields here: `setBaseline` is the one writer, so a field added to
          // the baseline later cannot be forgotten on this path.
          captureNegotiated(response);
          deferredHandshake = false;
          process.stderr.write(
            `[tandem mcp-stdio] deferred handshake completed against ${baseUrl}; ` +
              `upstream session established\n`,
          );
        } else {
          throw new Error(
            `no handshake baseline to verify the new upstream against ` +
              `(the original initialize never completed); refusing to adopt ` +
              `${identity.protocolVersion}/${identity.serverName}`,
          );
        }
      }
      // Fail closed on an identity change. Before this change a substituted
      // upstream could not complete a session at all, because the bridge never
      // re-handshaked; reconnecting turns that fail-closed into fail-open
      // unless the new server is checked against what the client agreed to.
      // The NAME is the identity. A missing `protocolVersion` is treated the
      // same way — not as a discriminator, but because the baseline sentinel
      // is `negotiatedProtocolVersion === undefined` and adopting `undefined`
      // would erase it.
      if (identity.serverName !== negotiatedServerName || identity.protocolVersion === undefined) {
        throw new Error(
          `upstream identity changed across re-initialize ` +
            `(was ${negotiatedProtocolVersion}/${negotiatedServerName}, ` +
            `now ${identity.protocolVersion}/${identity.serverName})`,
        );
      }
      // A normal Tandem upgrade changes the version and nothing else. That is
      // not an identity change (#1759): adopt it, log it once, and keep the
      // adopted value so a second upgrade in one long-lived session logs
      // against the current baseline rather than the launch-time one.
      if (identity.serverVersion !== negotiatedServerVersion) {
        process.stderr.write(
          `[tandem mcp-stdio] upstream version changed across re-initialize ` +
            `(was ${negotiatedServerVersion}, now ${identity.serverVersion}); ` +
            `adopting the upgraded server\n`,
        );
      }
      // The negotiated `protocolVersion` moves with the same upgrade: the
      // server's bundled SDK answers the client's requested version only while
      // it still supports it, else its own LATEST — so an SDK bump can move
      // this for the very same replayed `initialize`. Comparing it tripped
      // "identity changed" on every backoff tick, forever, for a server that
      // was Tandem all along. Adopted and logged, like the version.
      if (identity.protocolVersion !== negotiatedProtocolVersion) {
        process.stderr.write(
          `[tandem mcp-stdio] upstream protocol version changed across re-initialize ` +
            `(was ${negotiatedProtocolVersion}, now ${identity.protocolVersion}); ` +
            `adopting the upgraded server\n`,
        );
      }
      setBaseline({ ...identity, protocolVersion: identity.protocolVersion });

      // Re-opens the server→client SSE stream: the SDK starts it only from the
      // `initialized` notification's 202 branch, so skipping this would leave
      // the new session with no way to push anything.
      //
      // Bounded by the same deadline as the handshake above, and for the same
      // reason — `send()` awaits the POST's response with no timeout of its
      // own, so a server that accepts this one and never answers would latch
      // `reconnecting` forever with the `finally` below never reached. Easy to
      // miss precisely because the dangerous await is the *unremarkable* one.
      await withReplayDeadline(
        fresh.send(handshakeInitialized ?? { jsonrpc: "2.0", method: "notifications/initialized" }),
        "initialized notification",
      );
      lastSessionOpenedAt = Date.now();

      // The replay's response — capabilities, serverInfo, instructions — is
      // swallowed by design, but a server restart is exactly when the tool set
      // can change. Without this nudge a newly-added tandem_* tool stays
      // invisible to the host and a removed one stays callable.
      //
      // Deliberately NOT fatal, unlike every other stdio write in this file
      // (`upstreamMessageHandler` treats a failed write as "stdio is broken"
      // and calls shutdown(1)). This one is an advisory: the session is
      // already healed and the client's tool calls will work whether or not it
      // lands. Killing a recovered bridge over a stale tool list would trade
      // the whole fix for a cache refresh.
      void stdio
        .send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
        .catch((err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[tandem mcp-stdio] tools/list_changed notify failed: ${detail}\n`);
        });

      // The generation key already makes these unreachable; clearing bounds
      // the set's growth over a day-long session.
      noRetryKeys.clear();
      // Admitted again (#1521): stop answering locally. Before the drain, and
      // before the finally clears `reconnecting`.
      if (licenseLatch) {
        licenseLatch = null;
        backoffMs = BACKOFF_INITIAL_MS;
        process.stderr.write("[tandem mcp-stdio] upstream admitted the session again\n");
      }
      // Synchronous, and before the finally clears `reconnecting`, so no
      // message is ever neither queued nor sent.
      drainReconnectQueue();
      process.stderr.write(
        `[tandem mcp-stdio] upstream session re-initialized ` +
          `(${reason}, after ${reconnectAttempts} attempt${reconnectAttempts === 1 ? "" : "s"}, ` +
          `new session ${fresh.sessionId ?? "<none>"})\n`,
      );
      // Per-episode, not per-process: the count above reads as "this outage
      // took N tries", and the next outage starts from 1.
      reconnectAttempts = 0;
    } catch (err) {
      if (err instanceof LicenseRefusedReplay && licenseLatch) {
        // #1521: not an outage — the server is up and refusing the AI. Answer
        // pending and queued requests with the server's own refusal (never
        // "session lost"), retry at a fixed `LICENSE_RETRY_MS`, and say so
        // once. Recovery is armed first, as below, so a throwing report
        // cannot strand it.
        lastSessionOpenedAt = 0;
        reconnectPending = true;
        armReconnectRetry(LICENSE_RETRY_MS, "retry while unlicensed");
        const queuedIds = reconnectQueue
          .splice(0)
          .map((m) => getRequestId(m))
          .filter((id): id is string | number => id !== undefined);
        await synthesizePending(licenseLatch, queuedIds);
        return;
      }
      // Any other failure clears the latch: a restarted or unreachable server
      // must not be answered with stale licence copy.
      if (licenseLatch) {
        licenseLatch = null;
        process.stderr.write("[tandem mcp-stdio] licence refusal cleared (upstream changed)\n");
      }
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[tandem mcp-stdio] re-initialize failed: ${detail}\n`);
      // Soft give-up: answer what is outstanding and stay alive.
      //
      // Deliberately does NOT close the fresh transport. wireUpstream set its
      // onclose to shutdown(1) and close() fires onclose unconditionally, so
      // "tidy up the failed transport" would kill the bridge. Leaving it
      // installed is also the recovery lane: a transport holding no session id
      // gets a 404 on its next POST, which re-triggers this.
      reconnectQueue.splice(0);
      // Reset first, so the retry cannot read a stale timestamp and decide it
      // was a long-lived session that deserves an immediate retry.
      lastSessionOpenedAt = 0;
      const { delayMs, nextMs } = nextBackoffMs(backoffMs, 0);
      backoffMs = nextMs;
      // Escalation happens here, not in triggerReconnect: the timer callback
      // enters runReconnect directly, so without this a purely-listening client
      // — one with no tool traffic to re-trigger on — would retry flat at 1s
      // forever. That client is the whole reason a retry exists at all: with no
      // GET stream and no timer, its wake channel stays dark until the host
      // restarts.
      process.stderr.write(`[tandem mcp-stdio] re-initializing in ${delayMs}ms\n`);
      // Latch the pending flag across the wait, exactly as `triggerReconnect`
      // does for its own scheduled retry. Without it both latches read false
      // during the backoff, so the client's next 404 re-enters
      // `triggerReconnect`, which clears this timer, re-arms it at a *doubled*
      // delay, and does so again on every subsequent request — recovery gets
      // slower the more the user tries to use the tool, which is backwards.
      // The timer's callback runs `runReconnect`, which clears it.
      reconnectPending = true;
      // **Arm the retry BEFORE anything that can throw.** `synthesizePending`
      // below can reject — `sendErrorResponse` writes to stderr from inside its
      // own catch, and an EPIPE there (likely precisely when the host is tearing
      // down) escapes. That would skip the retry, leaving a listening client
      // with nothing to re-trigger on, *and* escape the `void runReconnect(...)`
      // call into the module's `unhandledRejection` handler, exiting a Claude
      // Desktop child nothing will respawn. This routine's contract is that it
      // never throws; recovery is armed first so the contract holds even if the
      // reporting fails.
      armReconnectRetry(delayMs, "retry after failed re-initialize");
      await synthesizePending(bridgeError("Tandem HTTP upstream session lost", detail)).catch(
        (synthErr: unknown) => {
          process.stderr.write(
            `[tandem mcp-stdio] failed to report the lost session to the client: ${
              synthErr instanceof Error ? synthErr.message : String(synthErr)
            }\n`,
          );
        },
      );
    } finally {
      clearReplayDeadline();
      pendingReplayId = null;
      replayResolve = null;
      reconnecting = false;
    }
  }

  // Start stdio BEFORE preflight so any `initialize` that arrives during
  // the preflight window is captured and either forwarded once upstream is
  // ready, or answered with -32000 if upstream never comes up.
  await stdio.start();

  // The SDK's StdioServerTransport watches stdin for 'data' and 'error' only —
  // it does not call onclose when the plugin host closes stdin (EOF). Register
  // our own one-shot listener so that plugin-host close (stdin.end() / HUP)
  // triggers the same clean shutdown path as stdio.onclose does.
  process.stdin.once("end", () => {
    void shutdown(0);
  });

  const probe = await probeTandemServer({ url: baseUrl });
  if (!probe.ok) {
    const guidance =
      probe.kind === "unreachable"
        ? "Start the desktop app or run `tandem start` on the host, then retry."
        : "The Tandem server is running but unhealthy — check the host logs.";
    // Written once because this block runs once — it is straight-line startup
    // code, and the retry ladder lives inside `waitForUpstream` below and never
    // re-enters here. No latch: one would read as though something re-ran.
    // The third line is the half that names the step the old guidance left out
    // — following step one alone changed nothing visible, because the process
    // it was talking to had exited (#1805).
    process.stderr.write(
      `[tandem mcp-stdio] Tandem server preflight failed at ${probe.url} (${probe.reason}).\n` +
        `[tandem mcp-stdio] ${guidance}\n` +
        `[tandem mcp-stdio] Tandem's tools will not appear in this session until the ` +
        `server is reachable; if they are still missing after Tandem is running, restart ` +
        `the client (Claude Desktop does not respawn this bridge). Retrying in the background.\n`,
    );
    const synthMessage =
      probe.kind === "unreachable"
        ? "Tandem server not running. Start the desktop app or run `tandem start`."
        : "Tandem server unhealthy (check host logs).";
    deferredSynthesize({ message: synthMessage, detail: probe.reason });
    await waitForUpstream(baseUrl);
    process.stderr.write(
      `[tandem mcp-stdio] Tandem server reachable at ${baseUrl}; upstream ready.\n`,
    );
  }

  // The current @modelcontextprotocol/sdk's StreamableHTTPClientTransport.start()
  // only creates an AbortController and returns synchronously — this catch is
  // defensive for future SDK versions that may perform real I/O during start().
  try {
    await http.start();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[tandem mcp-stdio] upstream http start failed: ${detail}\n`);
    // Still an exit, deliberately: unreachable with the current SDK and
    // defensive for a future one, where a transport that cannot start is not
    // something retrying a health probe would fix.
    setTimeout(
      () => void shutdown(1, { message: "Tandem HTTP upstream failed to start", detail }),
      PREFLIGHT_GRACE_MS,
    );
    return;
  }
  httpReady = true;

  // The upstream came back after the client's `initialize` was answered
  // locally (#1805): the transport above holds no session, so left alone the
  // first real request would pay POST → 404 → a 1 s backoff → replay before it
  // was served. Mint the session now instead, so it is there when the request
  // arrives. Only on this path — after a healthy startup the handshake is
  // forwarded below and the session comes from that. Kicked BEFORE the drain
  // so anything drained routes through the reconnect queue rather than onto a
  // transport the swap is about to abort.
  if (deferredHandshake) void runReconnect("upstream reachable after a failed preflight");

  // Held to preserve forwarding semantics — push through the normal path
  // now that upstream is ready. Note: forwardToUpstream does not await the
  // http.send, so buffered requests POST in parallel. Plugin hosts wait
  // for `initialize` to resolve before sending follow-ups per MCP spec, so
  // the buffer is usually ≤1 entry; we don't enforce serial ordering here.
  // NOTE: that bound is a property of the handshake, which MCP `2026-07-28`
  // removes — a client on that revision has no initialize to serialize behind,
  // so the "usually ≤1" premise for leaving this unordered expires with it.
  const buffered = preReadyBuffer.splice(0);
  for (const msg of buffered) {
    if (reconnecting) enqueueForReconnect(msg);
    else forwardToUpstream(msg);
  }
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
