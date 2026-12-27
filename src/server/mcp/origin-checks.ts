/**
 * The `/api` Host and Origin allowlists.
 *
 * A leaf on purpose: it imports constants only. `events/wake-socket.ts`,
 * `integrations/api-routes.ts` and `mcp/routes/shutdown.ts` need these two
 * checks, and while they lived in `mcp/api-routes.ts` (which imports every
 * route) each of those imports closed an import loop through half the server.
 * `tests/docs/import-cycles.test.ts` pins the files that are in a loop; keep
 * this file free of imports from `src/server`.
 */
import { TAURI_HOSTNAME, TAURI_LINUX_ORIGIN } from "../../shared/constants.js";

/**
 * Check if a Host header value is allowed (127.0.0.1 + `[::1]` + tauri.localhost +
 * optional extra hosts).
 *
 * Narrowed in #477 PR 2: the `localhost` hostname is no longer accepted on its own.
 * Tauri sends `Host: tauri.localhost`; the sidecar health checks use `127.0.0.1`.
 *
 * `[::1]` is admitted because ADR-056 accepts `TANDEM_BIND_HOST=::1`, and on that
 * bind `[::1]` is the only address the server answers on — the published
 * `wakeUrl` names it. Why that is safe: this check exists to stop DNS rebinding,
 * which needs the browser to send a Host naming a DOMAIN the attacker controls.
 * An IP literal cannot be rebound, so `[::1]` is exactly as safe as `127.0.0.1`,
 * already admitted. Only the canonical form is accepted; `[0:0:0:0:0:0:0:1]`,
 * zone ids and IPv4-mapped literals fail closed (browsers normalise to `[::1]`).
 * The Origin allowlist (`isLocalhostOrigin`) is deliberately NOT widened with it.
 *
 * @param host - The Host header value (may include port).
 * @param extraHosts - Additional hosts to allow (e.g. a LAN IP when
 *   TANDEM_BIND_HOST is non-loopback). Always empty for loopback binds.
 */
export function isHostAllowed(host: string | undefined, extraHosts: string[] = []): boolean {
  const raw = host ?? "";
  if (raw.startsWith("[")) {
    // Malformed (anything but `[addr]` or `[addr]:digits`) is refused here,
    // never handed on as a parsed sentinel.
    const inner = /^\[([^\]]*)\](?::\d+)?$/.exec(raw)?.[1];
    if (inner === undefined) return false;
    // Only an IPv6 extra host (stored bare, `fe80::1`) may match a bracketed
    // literal, so `[192.168.1.50]` never matches an IPv4 entry.
    return inner === "::1" || (inner.includes(":") && extraHosts.includes(inner));
  }
  const reqHost = raw.split(":")[0];
  if (reqHost === "127.0.0.1" || reqHost === TAURI_HOSTNAME) {
    return true;
  }
  return extraHosts.includes(reqHost);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check if an Origin header is an allowed local URL.
 *
 * Narrowed in #477 PR 2: of the *hostname* forms only `127.0.0.1` and
 * `tauri.localhost` are accepted; the bare `localhost` hostname is rejected to
 * align with the browser-distribution deprecation and remove a DNS-resolution
 * attack surface.
 *
 * This regex is not the whole allowlist — `isLocalhostOrigin` below also accepts
 * `TAURI_LINUX_ORIGIN` (`tauri://localhost`) via a separate exact-string branch.
 * Saying "only 127.0.0.1 and tauri.localhost are accepted" here read as a claim
 * about the accepted set and stopped being true when that branch was added
 * (#1307).
 */
export const LOCALHOST_ORIGIN_RE = new RegExp(
  `^https?://(127\\.0\\.0\\.1|${escapeRegExp(TAURI_HOSTNAME)})(:\\d+)?$`,
);
export function isLocalhostOrigin(origin: string | undefined): boolean {
  // The Linux Tauri WebView origin is the custom scheme `tauri://localhost`
  // (Windows uses `http://tauri.localhost`, matched by the regex above). It is
  // unforgeable by remote content, so an exact-string match is the precise
  // Linux analog — never a `tauri://*` wildcard.
  return origin === TAURI_LINUX_ORIGIN || LOCALHOST_ORIGIN_RE.test(origin ?? "");
}
