/**
 * The local-model endpoint rule (#1123, ADR-039, #2778): loopback or private
 * LAN IP literals only, over plain `http://`, with no credentials. Moved from
 * `src/server/local-model/config.ts` (which re-exports this rule) so the
 * add-model and first-run windows call the exact same function. Pure: the
 * global `URL` only (browser-safe).
 *
 * Allowed hosts:
 *  - Loopback: `127.0.0.1`, `localhost`, `[::1]`
 *  - IPv4 private LAN (RFC 1918): `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`
 *    (canonical dotted-decimal only, so obfuscated integer/octal/hex/short forms
 *    cannot disguise a LAN address in the Settings UI)
 *  - IPv6 Unique Local Address (RFC 4193): `fc00::/7` (`fc00::`–`fdff::`),
 *    bracketed literal with a 4-hex-digit first hextet (`/^f[cd][0-9a-f]{2}:/`)
 *
 * Explicitly rejected:
 *  - `0.0.0.0` (all-interfaces) and `[::]`
 *  - Known cloud metadata addresses inside `fc00::/7` (`METADATA_ULA_PREFIXES`)
 *  - Link-local IPv4 `169.254.0.0/16` (cloud metadata SSRF) and IPv6 `fe80::/10`
 *  - CGNAT `100.64.0.0/10` (shared ISP subscriber space + Alibaba IMDS)
 *  - IPv4-mapped IPv6 `[::ffff:...]`
 *  - Public IPs and arbitrary DNS / `.local` hostnames (no DNS resolution = no
 *    DNS rebinding)
 *  - Port `0`
 */

export type EndpointScope = "loopback" | "lan";

export type EndpointValidation =
  | { ok: true; url: URL; scope: EndpointScope }
  | { ok: false; code: EndpointRejectCode; message: string };

export type EndpointRejectCode =
  | "MALFORMED_URL"
  | "NON_HTTP"
  | "HAS_CREDENTIALS"
  | "NON_LOCAL_HOST";

/**
 * The loopback hosts we accept, post-normalization. The WHATWG URL parser
 * returns IPv6 hostnames **bracketed and lowercased** (`new URL("http://[::1]")`
 * → hostname `"[::1]"`), and IPv4 alternate encodings (`127.1`, `2130706433`,
 * `0177.0.0.1`) all normalize to `127.0.0.1`, so a literal compare against this
 * set after bracket-strip + lowercase covers the real cases. `0.0.0.0`
 * (all-interfaces) and any IPv4-mapped form (`[::ffff:7f00:1]`) are deliberately
 * NOT here — they're rejected, matching the strict `LoopbackUrl` posture.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** First 16-bit hextet in `0xfc00..0xfdff` (RFC 4193 ULA, `fc00::/7`).
 *  Requires 4 hex digits before `:` so `[fc::1]` (`00fc::1`) and `[fd1::1]`
 *  (`0fd1::1`) cannot match, and requires a colon so bare DNS names cannot. */
const IPV6_ULA_RE = /^f[cd][0-9a-f]{2}:/;

/**
 * Cloud metadata services with an address inside `fc00::/7`, by the /32 each
 * sits in. Matched on the bracket-stripped, lowercased `URL.hostname`: the
 * parser has already dropped leading zeros, and `::` cannot swallow a non-zero
 * hextet, so every spelling starts this way. A list of the known ones, not a
 * proof that no other cloud has one.
 */
const METADATA_ULA_PREFIXES: readonly string[] = [
  "fd00:ec2:", // AWS, fd00:ec2::254
  "fd20:ce:", // Google Cloud, fd20:ce::254
  "fd00:c1:", // Oracle Cloud, fd00:c1::a9fe:a9fe
  "fd00:42:", // Scaleway, fd00:42::42
  "fd00:a9fe:", // Akamai (Linode), fd00:a9fe:a9fe::1
];

const REJECT_MESSAGE =
  "Local-model endpoint must be an http URL on this computer (127.0.0.1, localhost, or [::1]) or a private LAN IP address (10.x.x.x, 172.16–31.x.x, 192.168.x.x, or [fc00::]/[fd00::]). Public addresses and hostnames are not supported.";

/** Whether a canonical dotted-decimal IPv4 host is in RFC 1918 private space. */
function isPrivateLanIpv4(host: string): boolean {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/** Whether a WHATWG `URL.hostname` (bracketed for IPv6) is an IPv6 ULA
 *  (`fc00::/7`) that is not a known cloud metadata address. */
function isPrivateLanIpv6(hostname: string): boolean {
  if (!hostname.startsWith("[") || !hostname.endsWith("]")) return false;
  const bare = hostname.slice(1, -1).toLowerCase();
  return IPV6_ULA_RE.test(bare) && !METADATA_ULA_PREFIXES.some((p) => bare.startsWith(p));
}

/**
 * Whether a WHATWG `URL.hostname` (bracketed for IPv6) names a private LAN IP
 * literal (RFC 1918 IPv4 or RFC 4193 IPv6 ULA). Shared with `loopback-fetch.ts`
 * so the proxy-free fetch guard uses the exact same private-LAN definition.
 */
export function isPrivateLanHost(hostname: string): boolean {
  return isPrivateLanIpv4(hostname) || isPrivateLanIpv6(hostname);
}

/**
 * Extract the raw host substring from an `http://` URL (with no credentials)
 * before WHATWG IPv4 canonicalization, so non-canonical encodings like
 * `http://167772161:11434`, `http://012.0.0.1:11434`, `http://192.168.1:11434`,
 * or `http://192.168.1.50.:11434` are rejected for LAN targets.
 */
function rawHttpIpv4Host(endpoint: string): string | null {
  const m = /^http:\/\/([^/?#]+)/i.exec(endpoint);
  if (!m) return null;
  const authority = m[1];
  if (authority.startsWith("[")) return null;
  return authority.split(":")[0];
}

/**
 * The origin a request to a validated endpoint goes to. `localhost` becomes
 * `127.0.0.1`: the checked name and the connected address are then the same
 * thing (#1295 L4), and a key saved for one is good for the other.
 */
export function requestOrigin(validated: URL): string {
  const url = new URL(validated);
  if (url.hostname.toLowerCase() === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

/** {@link requestOrigin} of an endpoint as typed or saved, or null if it is refused. */
export function endpointOrigin(endpoint: string): string | null {
  const check = validateEndpoint(endpoint.trim());
  return check.ok ? requestOrigin(check.url) : null;
}

/**
 * Validate a user-supplied local-model endpoint to the loopback-or-private-LAN
 * posture. Pure + synchronous. The server relies only on its own calls, at
 * resolve and again at fetch. The add-model and first-run windows also call it,
 * to decide whether Save is live; the server never trusts that.
 */
export function validateEndpoint(endpoint: string): EndpointValidation {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, code: "MALFORMED_URL", message: REJECT_MESSAGE };
  }
  if (url.protocol !== "http:") {
    return { ok: false, code: "NON_HTTP", message: REJECT_MESSAGE };
  }
  // Userinfo bypass guard (http://evil.com@127.0.0.1/).
  if (url.username !== "" || url.password !== "") {
    return { ok: false, code: "HAS_CREDENTIALS", message: REJECT_MESSAGE };
  }
  // Port 0 parses cleanly in WHATWG URL but is never a valid model endpoint.
  if (url.port === "0") {
    return { ok: false, code: "MALFORMED_URL", message: REJECT_MESSAGE };
  }
  // Strip the IPv6 brackets the parser adds, lowercase, then compare to the
  // explicit loopback set. `[0:0:0:0:0:0:0:1]` normalizes to `[::1]` → `::1`
  // (accepted); `[::ffff:127.0.0.1]` normalizes to `[::ffff:7f00:1]` → rejected.
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) {
    return { ok: true, url, scope: "loopback" };
  }
  if (isPrivateLanIpv6(url.hostname)) {
    return { ok: true, url, scope: "lan" };
  }
  if (isPrivateLanIpv4(url.hostname) && rawHttpIpv4Host(endpoint.trim()) === url.hostname) {
    return { ok: true, url, scope: "lan" };
  }
  return { ok: false, code: "NON_LOCAL_HOST", message: REJECT_MESSAGE };
}
