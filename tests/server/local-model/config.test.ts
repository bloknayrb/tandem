import { describe, expect, it } from "vitest";
import {
  MODEL_SAVE_REASON,
  modelSaveReason,
  pickerSaveReason,
} from "../../../src/client/utils/local-model-copy.js";
import {
  type EndpointRejectCode,
  validateEndpoint,
} from "../../../src/server/local-model/config.js";
import * as shared from "../../../src/shared/models/local-endpoint.js";

/**
 * The endpoint allowlist is the SSRF regression gate for the local-model
 * outbound surface (#1123, ADR-039 — loopback-only for v1.0). The cases that
 * actually break are the IPv6/bracket and alternate-IP-encoding forms, so they
 * are asserted explicitly. The security review verified (on this Node) that the
 * WHATWG URL parser normalizes alt-encodings to `127.0.0.1` and keeps IPv6
 * hostnames bracketed — these tests pin that behavior so a refactor of the
 * bracket-strip / lowercase compare can't silently widen or break the allowlist.
 */
describe("validateEndpoint — loopback + private LAN IP allowlist (SSRF gate)", () => {
  const acceptedLoopback = [
    ["plain 127.0.0.1 + port", "http://127.0.0.1:11434"],
    ["127.0.0.1 no port", "http://127.0.0.1"],
    ["localhost + port", "http://localhost:1234"],
    ["localhost + path", "http://localhost/v1/chat/completions"],
    ["uppercase host", "http://LOCALHOST:11434"],
    ["bracketed ::1 (the bracket-bug case)", "http://[::1]:11434"],
    ["expanded ipv6 loopback", "http://[0:0:0:0:0:0:0:1]:11434"],
    ["dotted-decimal short form", "http://127.1:11434"],
    ["decimal ip", "http://2130706433:11434"],
    ["octal ip", "http://0177.0.0.1:11434"],
    ["trailing-dot host", "http://127.0.0.1.:11434"],
  ] as const;

  it.each(acceptedLoopback)("accepts loopback %s", (_label, url) => {
    const r = validateEndpoint(url);
    expect(r.ok, `${url} should be accepted`).toBe(true);
    if (r.ok) expect(r.scope).toBe("loopback");
  });

  const acceptedLan = [
    ["RFC 1918 192.168.0.0/16", "http://192.168.1.50:11434"],
    ["RFC 1918 192.168.0.0 lower bound", "http://192.168.0.1:11434"],
    ["RFC 1918 192.168.255.254 upper bound", "http://192.168.255.254:11434"],
    ["RFC 1918 10.0.0.0/8", "http://10.0.0.5:11434"],
    ["RFC 1918 10.255.255.254 upper bound", "http://10.255.255.254:11434"],
    ["RFC 1918 172.16.0.0/12 lower bound", "http://172.16.0.1:11434"],
    ["RFC 1918 172.31.255.254 upper bound", "http://172.31.255.254:11434"],
    ["LAN IP no port", "http://192.168.1.50"],
    ["LAN IP with path", "http://192.168.1.50:11434/v1"],
    ["whitespace-padded LAN IPv4", "  http://192.168.1.50:11434  "],
    ["IPv6 ULA fc00::/7 lower", "http://[fc00::1]:11434"],
    ["IPv6 ULA fd00::/8", "http://[fd12:3456:789a::1]:11434"],
    ["IPv6 ULA beside the AWS metadata prefix", "http://[fd00:ec20::1]:11434"],
    ["IPv6 ULA with ec2 in a later hextet", "http://[fd00::ec2:254]:11434"],
    ["IPv6 ULA upper hextet fdff", "http://[fdff::1]:11434"],
  ] as const;

  it.each(acceptedLan)("accepts private LAN %s", (_label, url) => {
    const r = validateEndpoint(url);
    expect(r.ok, `${url} should be accepted`).toBe(true);
    if (r.ok) expect(r.scope).toBe("lan");
  });

  const rejected: ReadonlyArray<readonly [string, string, EndpointRejectCode]> = [
    ["all-interfaces 0.0.0.0", "http://0.0.0.0:11434", "NON_LOCAL_HOST"],
    ["IPv6 unspecified [::]", "http://[::]:11434", "NON_LOCAL_HOST"],
    ["other 127/8 loopback", "http://127.0.0.2:11434", "NON_LOCAL_HOST"],
    ["172.15.255.255 (just below 172.16/12)", "http://172.15.255.255:11434", "NON_LOCAL_HOST"],
    ["172.32.0.0 (just above 172.16/12)", "http://172.32.0.0:11434", "NON_LOCAL_HOST"],
    ["link-local cloud metadata 169.254.169.254", "http://169.254.169.254:80", "NON_LOCAL_HOST"],
    ["CGNAT 100.64.0.1", "http://100.64.0.1:11434", "NON_LOCAL_HOST"],
    ["Alibaba IMDS 100.100.100.200", "http://100.100.100.200:80", "NON_LOCAL_HOST"],
    ["public IPv4", "http://8.8.8.8:11434", "NON_LOCAL_HOST"],
    ["public hostname", "http://ollama.example.com:11434", "NON_LOCAL_HOST"],
    ["mDNS .local hostname (no DNS)", "http://mac-studio.local:11434", "NON_LOCAL_HOST"],
    ["DNS name starting with 10.", "http://10.evil.com:11434", "NON_LOCAL_HOST"],
    ["DNS name starting with fc", "http://fc2.com:11434", "NON_LOCAL_HOST"],
    ["DNS name starting with fd", "http://fd.example.com:11434", "NON_LOCAL_HOST"],
    ["IPv6 link-local fe80::1", "http://[fe80::1]:11434", "NON_LOCAL_HOST"],
    ["IPv6 non-ULA [fc::1] (00fc::1)", "http://[fc::1]:11434", "NON_LOCAL_HOST"],
    ["IPv6 non-ULA [fd1::1] (0fd1::1)", "http://[fd1::1]:11434", "NON_LOCAL_HOST"],
    ["IPv6 NAT64 [64:ff9b::10.0.0.1]", "http://[64:ff9b::10.0.0.1]:11434", "NON_LOCAL_HOST"],
    [
      "ipv4-mapped ipv6 loopback (rejected by design)",
      "http://[::ffff:127.0.0.1]:11434",
      "NON_LOCAL_HOST",
    ],
    [
      "ipv4-mapped ipv6 LAN (rejected by design)",
      "http://[::ffff:192.168.1.50]:11434",
      "NON_LOCAL_HOST",
    ],
    ["non-canonical LAN integer IP", "http://167772161:11434", "NON_LOCAL_HOST"],
    ["non-canonical LAN octal IP", "http://012.0.0.1:11434", "NON_LOCAL_HOST"],
    ["non-canonical LAN short form", "http://10.1:11434", "NON_LOCAL_HOST"],
    ["non-canonical LAN trailing dot", "http://192.168.1.50.:11434", "NON_LOCAL_HOST"],
    ["AWS metadata ULA", "http://[fd00:ec2::254]", "NON_LOCAL_HOST"],
    ["AWS metadata ULA, other spelling", "http://[FD00:0EC2:0:0::0254]:80", "NON_LOCAL_HOST"],
    ["Google metadata ULA", "http://[fd20:ce::254]", "NON_LOCAL_HOST"],
    ["Oracle metadata ULA", "http://[fd00:c1::a9fe:a9fe]", "NON_LOCAL_HOST"],
    ["Oracle metadata ULA, dotted tail", "http://[fd00:c1::169.254.169.254]", "NON_LOCAL_HOST"],
    ["Scaleway metadata ULA", "http://[fd00:42::42]", "NON_LOCAL_HOST"],
    ["Akamai metadata ULA", "http://[fd00:a9fe:a9fe::1]", "NON_LOCAL_HOST"],
    ["IPv6 zone id", "http://[fc00::1%25eth0]:11434", "MALFORMED_URL"],
    ["port 0 on loopback", "http://127.0.0.1:0", "MALFORMED_URL"],
    ["port 0 on LAN", "http://192.168.1.50:0", "MALFORMED_URL"],
    ["https scheme loopback", "https://127.0.0.1:11434", "NON_HTTP"],
    ["https scheme LAN", "https://192.168.1.50:11434", "NON_HTTP"],
    ["ftp scheme", "ftp://127.0.0.1", "NON_HTTP"],
    ["userinfo bypass", "http://evil.com@127.0.0.1/", "HAS_CREDENTIALS"],
    ["password bypass on LAN", "http://user:pass@192.168.1.50:11434/", "HAS_CREDENTIALS"],
    ["not a url", "not a url at all", "MALFORMED_URL"],
  ];

  it.each(rejected)("rejects %s", (_label, url, code) => {
    const r = validateEndpoint(url);
    expect(r.ok, `${url} should be rejected`).toBe(false);
    if (!r.ok) expect(r.code).toBe(code);
  });
});

// #1123, the add-model window's fields (R3.5): one rule. The server's import is
// the shared function itself, so the cases above are the parity proof.
describe("validateEndpoint — one rule, shared with the add-model window", () => {
  it("config.js re-exports the shared function, not a copy", () => {
    expect(validateEndpoint).toBe(shared.validateEndpoint);
  });
});

// R3.1 rows 2 to 6, the strings as literals (never built from the product's).
describe("modelSaveReason (R3.1, R5, #2778)", () => {
  const U5 = "The API key can't contain spaces or special characters. Check it and paste it again.";
  const U1 = "Enter a Model ID to save.";
  const U2 = "Enter an Endpoint to save.";
  const U3 =
    "The Endpoint must start with http:// and name this computer (127.0.0.1, localhost or [::1]) or a private LAN IP address (such as 192.168.1.50), with no user name or password.";
  const U4 =
    "The Endpoint is not a complete address. Check it, including the port number (for example http://127.0.0.1:11434).";
  const rows: ReadonlyArray<readonly [string, string, string | null]> = [
    ["", "http://127.0.0.1:1234", U1],
    ["   ", "http://127.0.0.1:1234", U1],
    ["", "http://ollama.example.com:11434", U1], // first match
    ["m", "", U2],
    ["m", "   ", U2],
    ["m", "http://127.0.0.1:99999", U4],
    ["m", "http://127.0.0.1:12a", U4],
    ["m", "http://", U4],
    ["m", " http://127.0.0.1:99999", U4],
    ["m", "HTTP://127.0.0.1:99999", U4],
    ["m", "127.0.0.1:1234", U3],
    ["m", "localhost:11434", U3],
    ["m", "https://127.0.0.1:1234", U3],
    ["m", "https://192.168.1.5:11434", U3],
    ["m", "http://u:p@127.0.0.1:1234", U3],
    ["m", "http://ollama.example.com:11434", U3],
    ["m", "http://mac-studio.local:11434", U3],
    ["m", "http://localhost.example:1", U3],
    ["m", "http://0.0.0.0:1", U3],
    ["m", "http://127.0.0.1:1234", null],
    ["m", "http://localhost:1234", null],
    ["m", "http://[::1]:1234", null],
    ["m", "http://192.168.1.5:11434", null],
    ["m", "http://10.0.0.5:11434", null],
    ["m", "http://172.16.0.10:11434", null],
    ["m", "http://[fd00::1]:11434", null],
    ["m", "  http://127.0.0.1:1  ", null],
  ];
  it.each(rows)("model %j, endpoint %j", (modelId, endpoint, reason) => {
    expect(modelSaveReason({ modelId, endpoint, apiKey: "" })).toBe(reason);
  });
  it("the exported strings are the literals", () => {
    expect(MODEL_SAVE_REASON).toEqual({
      noModelId: U1,
      noEndpoint: U2,
      notThisComputer: U3,
      incomplete: U4,
      badApiKey: U5,
    });
  });
  const ok = { modelId: "m", endpoint: "http://127.0.0.1:1" };
  it.each([
    ["sk-abc_123!~", null],
    ["  sk-abc  ", null],
    ["   ", null],
    ["sk abc", U5],
    ["sk-abc\r\nx: y", U5],
    ["sk-é", U5],
    ["\u2022\u2022\u2022", U5],
    ["x".repeat(8193), U5],
  ])("API key %j", (apiKey, reason) => {
    expect(modelSaveReason({ ...ok, apiKey })).toBe(reason);
  });
  it("an address is named before a bad API key", () => {
    expect(modelSaveReason({ modelId: "m", endpoint: "", apiKey: "a b" })).toBe(U2);
  });
});

// 26a: the first-run window's reasons. Same rule as the add-model window's,
// the field named "Endpoint URL" (R-a). Literals, never the product's strings.
describe("pickerSaveReason (26a, #2778)", () => {
  const P_BOTH = "Enter an Endpoint URL and a Model ID to save.";
  const P_ENDPOINT = "Enter an Endpoint URL to save.";
  const P_ID = "Enter a Model ID to save.";
  const P3 =
    "The Endpoint URL must start with http:// and name this computer (127.0.0.1, localhost or [::1]) or a private LAN IP address (such as 192.168.1.50), with no user name or password.";
  const P4 =
    "The Endpoint URL is not a complete address. Check it, including the port number (for example http://127.0.0.1:11434).";
  // [modelId, endpoint, reason]
  const rows: ReadonlyArray<readonly [string, string, string | null]> = [
    ["", "", P_BOTH],
    ["  ", "  ", P_BOTH],
    ["m", "", P_ENDPOINT],
    ["m", "   ", P_ENDPOINT],
    ["", "http://127.0.0.1:1234", P_ID],
    ["   ", "http://127.0.0.1:1234", P_ID],
    ["", "http://ollama.example.com:11434", P_ID], // blank ranks above a refused address
    ["m", "http://127.0.0.1:99999", P4],
    ["m", "http://127.0.0.1:12a", P4],
    ["m", "http://", P4],
    ["m", " http://127.0.0.1:99999", P4],
    ["m", "HTTP://127.0.0.1:99999", P4],
    ["m", "127.0.0.1:1234", P3],
    ["m", "not a url", P3],
    ["m", "localhost:11434", P3],
    ["m", "https://127.0.0.1:1234", P3],
    ["m", "https://192.168.1.5:11434", P3],
    ["m", "http://u:p@127.0.0.1:1234", P3],
    ["m", "http://ollama.example.com:11434", P3],
    ["m", "http://mac-studio.local:11434", P3],
    ["m", "http://localhost.example:1", P3],
    ["m", "http://0.0.0.0:1", P3],
    ["m", "http://127.0.0.1:1234", null],
    ["m", "http://localhost:1234", null],
    ["m", "http://[::1]:1234", null],
    ["m", "http://192.168.1.5:11434", null],
    ["m", "http://10.0.0.5:11434", null],
    ["m", "  http://127.0.0.1:1  ", null],
  ];
  it.each(rows)("model %j, endpoint %j", (modelId, endpoint, reason) => {
    expect(pickerSaveReason({ modelId, endpoint })).toBe(reason);
  });
});
