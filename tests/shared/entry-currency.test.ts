import { describe, expect, it } from "vitest";
import {
  channelEntryCurrency,
  type EntryCurrency,
  type EntryExpectation,
  tandemEntryCurrency,
} from "../../src/shared/integrations/entry-currency.js";

/**
 * #1610 — the evaluator `tandem doctor` asks "is this an entry an older Tandem
 * wrote?". The writer pin (`tests/server/integrations/entry-currency-writer-pin.test.ts`)
 * proves every shape the writer emits reads current; this file covers the arms,
 * the false-positive controls and totality.
 */

const BASE = "http://127.0.0.1:3479";
/** Sentinels: none may ever appear in a result (review L3). */
const TOKEN = "SENTINELtoken".padEnd(40, "Z");
const NODE = "/opt/sentinel-prefix/bin/node";
const BRIDGE = "/opt/sentinel-prefix/lib/node_modules/tandem-editor/dist/stdio-bridge/index.js";
const CHANNEL = "/opt/sentinel-prefix/lib/node_modules/tandem-editor/dist/channel/index.js";
const OLD_PIN = "0.0.1";

const exp = (over: Partial<EntryExpectation> = {}): EntryExpectation => ({
  mcpBase: BASE,
  claudeCodeBridgeWritable: false,
  desktopStdio: "npx",
  npxSpecVersion: "1.2.3",
  ...over,
});
const npx = (spec: string, env?: unknown) => ({
  command: "npx",
  args: ["-y", spec, "mcp-stdio"],
  ...(env === undefined ? {} : { env }),
});
const bridge = (command = NODE, script = BRIDGE, env: unknown = { TANDEM_URL: BASE }) => ({
  command,
  args: [script],
  env,
});
/** Claude Desktop's npx entry as Tandem writes it: always with its own URL. */
const npxD = (spec: string) => npx(spec, { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN });
const http = (url = `${BASE}/mcp`) => ({
  type: "http",
  url,
  headers: { Authorization: `Bearer ${TOKEN}` },
});

const STALE_TRANSPORT: EntryCurrency = { kind: "stale", fields: ["transport"] };
const STALE_PIN: EntryCurrency = { kind: "stale", fields: ["npx-version"] };
const CURRENT: EntryCurrency = { kind: "current" };
const NOT_OURS: EntryCurrency = { kind: "not-ours" };

describe("tandemEntryCurrency — Claude Desktop", () => {
  it.each<[string, unknown, Partial<EntryExpectation>, EntryCurrency]>([
    ["an npx pin older than this build", npxD(`tandem-editor@${OLD_PIN}`), {}, STALE_PIN],
    ["an unpinned npx spec (the writer pins now)", npxD("tandem-editor"), {}, STALE_PIN],
    ["the npx pin this build writes", npxD("tandem-editor@1.2.3"), {}, CURRENT],
    // H1: forward only — a checkout older than the install never suggests a downgrade.
    ["an npx pin NEWER than this build", npxD("tandem-editor@9.0.0"), {}, CURRENT],
    ["an older prerelease pin", npxD("tandem-editor@1.2.3-rc.1"), {}, STALE_PIN],
    [
      "any npx entry when this build writes the node bridge",
      npxD("tandem-editor@1.2.3"),
      { desktopStdio: "node-bridge" },
      STALE_TRANSPORT,
    ],
    ["Tandem's direct-HTTP entry (Desktop is always stdio)", http(), {}, STALE_TRANSPORT],
    ["the node bridge", bridge(), {}, CURRENT],
    [
      "the node bridge, when this build would write npx",
      bridge(),
      { desktopStdio: "npx" },
      CURRENT,
    ],
    ["the node bridge with no env", bridge(NODE, BRIDGE, undefined), {}, CURRENT],
  ])("%s", (_label, entry, over, want) => {
    expect(tandemEntryCurrency("claude-desktop", entry, exp(over))).toEqual(want);
  });

  it("states no npx-version expectation when this build's version is unknown", () => {
    for (const v of ["0.0.0-unknown", "not-a-version"]) {
      expect(
        tandemEntryCurrency("claude-desktop", npxD("tandem-editor"), exp({ npxSpecVersion: v })),
      ).toEqual(CURRENT);
    }
  });
});

describe("tandemEntryCurrency — Claude Code", () => {
  it.each<[string, unknown, Partial<EntryExpectation>, EntryCurrency]>([
    // Cloud review 7: stale only where this build would write the bridge.
    // Where it would write direct HTTP instead, replacing a working npx bridge
    // would lose session attribution, so the entry stays current.
    [
      "an npx entry when the bridge is writable",
      npx("tandem-editor@1.2.3"),
      { claudeCodeBridgeWritable: true },
      STALE_TRANSPORT,
    ],
    ["an npx entry when the bridge is not writable", npx("tandem-editor@1.2.3"), {}, CURRENT],
    [
      "direct HTTP when the bridge is writable",
      http(),
      { claudeCodeBridgeWritable: true },
      STALE_TRANSPORT,
    ],
    ["direct HTTP when the bridge is not writable", http(), {}, CURRENT],
    ["the bridge, whatever the verdict", bridge(), {}, CURRENT],
    ["the bridge, bridge writable", bridge(), { claudeCodeBridgeWritable: true }, CURRENT],
  ])("%s", (_label, entry, over, want) => {
    expect(tandemEntryCurrency("claude-code", entry, exp(over))).toEqual(want);
  });
});

describe("the npx arm mirrors the boot sweep's env gates (review B1)", () => {
  const old = `tandem-editor@${OLD_PIN}`;
  const foreign = [
    { TANDEM_URL: BASE, NODE_OPTIONS: "--x" },
    { TANDEM_URL: "http://127.0.0.1:4000" },
    { TANDEM_URL: "http://localhost:3479" },
  ];

  it("claude-code: only Tandem's env keys, and its own URL or none (no Tandem writer sets one here)", () => {
    const kind = (e: unknown) =>
      tandemEntryCurrency("claude-code", e, exp({ claudeCodeBridgeWritable: true })).kind;
    expect(kind(npx(old, { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN }))).toBe("stale");
    expect(kind(npx(old, { TANDEM_AUTH_TOKEN: TOKEN }))).toBe("stale");
    expect(kind(npx(old))).toBe("stale");
    for (const env of foreign) expect(kind(npx(old, env))).toBe("not-ours");
  });

  // Review finding 3: GATE 3 exactly. The desktop writer always sets its own
  // URL, so an entry without one is not Tandem's.
  it("claude-desktop: only Tandem's env keys, and exactly its own URL", () => {
    const kind = (e: unknown) => tandemEntryCurrency("claude-desktop", e, exp()).kind;
    expect(kind(npx(old, { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN }))).toBe("stale");
    expect(kind(npx(old, { TANDEM_URL: BASE }))).toBe("stale");
    expect(kind(npx(old, { TANDEM_AUTH_TOKEN: TOKEN }))).toBe("not-ours");
    expect(kind(npx(old, {}))).toBe("not-ours");
    expect(kind(npx(old))).toBe("not-ours");
    for (const env of foreign) expect(kind(npx(old, env))).toBe("not-ours");
  });
});

describe("not-ours: what the existing rows describe, never re-applied", () => {
  const entries: Array<[string, unknown]> = [
    ["a moved-port HTTP entry", http("http://127.0.0.1:4000/mcp")],
    ["the legacy localhost entry", http("http://localhost:3479/mcp")],
    [
      "an HTTP entry with an extra header",
      { ...http(), headers: { Authorization: `Bearer ${TOKEN}`, X: "1" } },
    ],
    ["a bridge with extra env keys", bridge(NODE, BRIDGE, { TANDEM_URL: BASE, EXTRA: "1" })],
    ["a relative command", bridge("bin/node")],
    ["a bare node", bridge("node")],
    ["a foreign script", bridge(NODE, "/opt/other/server.js")],
    ["npx with extra flags", { command: "npx", args: ["-y", "tandem-editor", "mcp-stdio", "--x"] }],
    ["an npx dist-tag", npx("tandem-editor@latest")],
    // L4: the extended-length and UNC prefixes are refused by the Node allowlist.
    [
      "a \\\\?\\ Node",
      bridge("\\\\?\\C:\\Program Files\\nodejs\\node.exe", "C:\\t\\dist\\stdio-bridge\\index.js"),
    ],
    ["a UNC Node", bridge("\\\\server\\share\\node.exe", "C:\\t\\dist\\stdio-bridge\\index.js")],
  ];
  it.each(entries)("%s", (_label, entry) => {
    for (const client of ["claude-code", "claude-desktop"] as const) {
      expect(
        tandemEntryCurrency(client, entry, exp({ claudeCodeBridgeWritable: true })),
        client,
      ).toEqual(NOT_OURS);
    }
  });
});

describe("Windows shapes (review L4)", () => {
  it("reads a Windows node bridge and the desktop sidecar Node as current", () => {
    const script = "C:\\Program Files\\Tandem\\dist\\stdio-bridge\\index.js";
    for (const command of [
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files\\Tandem\\node-sidecar-x86_64-pc-windows-msvc.exe",
    ]) {
      expect(tandemEntryCurrency("claude-desktop", bridge(command, script), exp())).toEqual(
        CURRENT,
      );
      expect(tandemEntryCurrency("claude-code", bridge(command, script), exp())).toEqual(CURRENT);
    }
  });
});

describe("totality (review M1)", () => {
  const hostile: Array<[string, unknown]> = [
    ["null", null],
    ["a string", "npx"],
    ["an array", [npx("tandem-editor")]],
    ["env as an array", npx("tandem-editor", [])],
    ["env as null", npx("tandem-editor", null)],
    ["args not an array", { command: "npx", args: "-y tandem-editor mcp-stdio" }],
    [
      "a __proto__ env key",
      JSON.parse(
        '{"command":"npx","args":["-y","tandem-editor","mcp-stdio"],"env":{"__proto__":{"TANDEM_URL":"x"}}}',
      ),
    ],
    ["a __proto__ entry key", JSON.parse('{"__proto__":{"command":"npx"},"type":"http"}')],
    [
      "a throwing getter",
      Object.defineProperty({}, "command", {
        enumerable: true,
        get() {
          throw new Error("boom");
        },
      }),
    ],
  ];
  it.each(hostile)("%s reads not-ours and never throws", (_label, entry) => {
    for (const client of ["claude-code", "claude-desktop"] as const) {
      expect(tandemEntryCurrency(client, entry, exp())).toEqual(NOT_OURS);
    }
    expect(channelEntryCurrency(entry)).toEqual(NOT_OURS);
  });
});

describe("channelEntryCurrency", () => {
  it.each<[string, unknown, EntryCurrency]>([
    [
      "the shape Tandem writes",
      { command: NODE, args: [CHANNEL], env: { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN } },
      CURRENT,
    ],
    [
      "Windows-shaped",
      { command: "C:\\n\\node.exe", args: ["C:\\t\\dist\\channel\\index.js"] },
      CURRENT,
    ],
    ["a bare node", { command: "node", args: [CHANNEL] }, NOT_OURS],
    [
      "the plugin manifest's npx tuple",
      { command: "npx", args: ["-y", "tandem-editor@1.2.3", "channel"] },
      NOT_OURS,
    ],
    [
      "extra env",
      { command: NODE, args: [CHANNEL], env: { TANDEM_URL: BASE, EXTRA: "1" } },
      NOT_OURS,
    ],
    ["the bridge script", { command: NODE, args: [BRIDGE] }, NOT_OURS],
  ])("%s", (_label, entry, want) => {
    expect(channelEntryCurrency(entry)).toEqual(want);
  });
});

describe("results carry enums only (review I1, L3)", () => {
  it("no result holds a value from the entry", () => {
    const inputs: unknown[] = [
      npx(`tandem-editor@${OLD_PIN}`, { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN }),
      http(),
      bridge(NODE, BRIDGE, { TANDEM_URL: BASE, TANDEM_AUTH_TOKEN: TOKEN }),
      { command: NODE, args: [CHANNEL], env: { TANDEM_AUTH_TOKEN: TOKEN } },
    ];
    const results = inputs.flatMap((e) => [
      tandemEntryCurrency("claude-desktop", e, exp({ desktopStdio: "node-bridge" })),
      tandemEntryCurrency("claude-desktop", e, exp()),
      tandemEntryCurrency("claude-code", e, exp({ claudeCodeBridgeWritable: true })),
      channelEntryCurrency(e),
    ]);
    const text = JSON.stringify(results);
    for (const sentinel of ["SENTINEL", "sentinel-prefix", OLD_PIN, BASE]) {
      expect(text).not.toContain(sentinel);
    }
    for (const r of results) {
      expect(Object.keys(r).every((k) => k === "kind" || k === "fields")).toBe(true);
      expect(["current", "stale", "not-ours"]).toContain(r.kind);
      if (r.kind === "stale") {
        for (const f of r.fields) expect(["transport", "npx-version"]).toContain(f);
      }
    }
  });

  it("returns a fresh object each call (no shared, mutable result)", () => {
    const a = tandemEntryCurrency("claude-code", npx("tandem-editor"), exp());
    const b = tandemEntryCurrency("claude-code", npx("tandem-editor"), exp());
    expect(a).not.toBe(b);
    if (a.kind === "stale" && b.kind === "stale") expect(a.fields).not.toBe(b.fields);
  });
});
