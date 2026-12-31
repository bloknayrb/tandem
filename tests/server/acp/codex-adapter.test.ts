import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCodexAdapter } from "../../../src/server/acp/adapters/codex.js";
import {
  type CodexInEffect,
  codexEnv,
  codexLimits,
  isTooOldCodex,
  leftOn,
  limitArguments,
  limitsHold,
  parseFeatures,
  parseServers,
  serversOff,
} from "../../../src/server/acp/adapters/codex-policy.js";
import type { AcpCall, AcpSpawnContext } from "../../../src/server/acp/adapters/types.js";
import { createCallBook, ranForeignTool } from "../../../src/server/acp/call-book.js";
import { AcpRpcError } from "../../../src/server/acp/transport.js";

/** Codex as the managed agent (ADR-060): what Tandem reads of it, and the
 *  limits it checks. Shapes as measured on codex 0.165 to 0.181 and codex-acp 2.17.0. */

const SERVER = "tandem_a1b2c3";
const adapter = createCodexAdapter();

describe("reading Codex's calls", () => {
  const first = (rawInput: unknown, over: object = {}) => ({
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    kind: "execute",
    status: "in_progress",
    title: `${SERVER}: tandem_edit`,
    rawInput,
    ...over,
  });
  const call = (over: object = {}) =>
    first({ server: SERVER, tool: "tandem_edit", arguments: { from: 1 }, ...over });
  const read = (update: object, before?: AcpCall) =>
    adapter.readCall(update as never, before, SERVER);

  it("takes the tool and its arguments from the first update and keeps them", () => {
    const known = read(call());
    expect(known).toMatchObject({ tool: "tandem_edit", args: { from: 1 } });
    const later = { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" };
    expect(read(later, known)).toBe(known);
  });

  it("never takes a title, another server, or a command for one of Tandem's tools", () => {
    expect(read(first(undefined)).tool).toBeNull();
    expect(read(first({ command: ["ls"] })).tool).toBeNull();
    expect(read(call({ server: "tandem" })).tool).toBeNull();
    expect(read(call({ tool: 7 })).tool).toBeNull();
  });

  it("knows nothing of a call that turns into another", () => {
    const known = read(call());
    expect(read(call({ tool: "tandem_reply" }), known).tool).toBeNull();
    expect(read(first({ command: ["ls"] }), known).tool).toBeNull();
  });

  it("lets Codex list Tandem's own resources, and nobody else's", () => {
    const ran = (rawInput: object) => {
      const book = createCallBook(adapter, SERVER);
      const news = book.note(first(rawInput, { status: "completed" }) as never);
      return news !== null && ranForeignTool(news);
    };
    const list = { server: "codex", tool: "list_mcp_resources" };
    expect(ran({ ...list, arguments: {} })).toBe(false);
    expect(ran({ ...list, arguments: { server: SERVER } })).toBe(false);
    expect(ran({ ...list, arguments: { server: "notes" } })).toBe(true);
    expect(ran({ ...list, tool: "read_file", arguments: {} })).toBe(true);
    expect(ran({ command: ["ls"] })).toBe(true);
  });

  it("matches a request to an open call, and only when it says it is about an MCP tool", () => {
    const known = read(call());
    const ask = (meta: object | undefined, before: AcpCall | undefined) =>
      adapter.readRequest({ _meta: meta } as never, before, SERVER).tool;
    const mcp = { is_mcp_tool_approval: true };
    expect(ask(mcp, known)).toBe("tandem_edit");
    expect(ask(undefined, known)).toBeNull();
    expect(ask(mcp, undefined)).toBeNull();
    // Finished: the call book has dropped its arguments.
    expect(ask(mcp, { ...known, args: undefined })).toBeNull();
  });

  it("does not let a later update make a foreign call look harmless", () => {
    const foreign = read(first({ command: ["ls"] }));
    const list = first({ server: "codex", tool: "list_mcp_resources", arguments: {} });
    expect(read(list).harmless).toBe(true);
    expect(read(list, foreign).harmless).toBe(false);
  });

  it("reads a call afresh when the model reuses the id of a finished one", () => {
    const book = createCallBook(adapter, SERVER);
    book.note(call() as never);
    book.note({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
    } as never);
    const reply = { server: SERVER, tool: "tandem_reply", arguments: { text: "a" } };
    book.note(first(reply) as never);
    expect(book.get("c1")).toMatchObject({ tool: "tandem_reply", args: { text: "a" } });
  });

  it("knows what the errors of a prompt mean", () => {
    const means = (message: string, code = -32603) =>
      adapter.classifyTurnError(new AcpRpcError(code, message));
    expect(means("Authentication required")).toBe("auth-required");
    expect(means("Spending limit reached", -32003)).toBe("usage-limit");
    expect(means("Start a new session", 1001)).toBe("crashed");
    expect(means("stream disconnected")).toBe("error");
    expect(adapter.classifyTurnError("anything else")).toBe("error");
  });
});

describe("Codex's limits", () => {
  const LISTED = [
    "apps                              stable             true",
    "shell_tool                        under development  true",
    "pets                              stable             true",
    "tool_call_mcp_elicitation         stable             true",
    "",
  ].join("\r\n");

  it("reads what Codex lists", () => {
    expect([...parseFeatures(LISTED)]).toEqual([
      ["apps", true],
      ["shell_tool", true],
      ["pets", true],
      ["tool_call_mcp_elicitation", true],
    ]);
    expect([...parseServers('[{"name":"a","enabled":false},{"name":"b.c"}]')]).toEqual([
      ["a", false],
      ["b.c", true],
    ]);
    // A heading, a warning, a name of a kind not seen yet: a later Codex may.
    expect([...parseFeatures("NAME STAGE ENABLED\nnew-tool  under development  true")]).toEqual([
      ["new-tool", true],
    ]);
    // No stage. And one that cannot be read may be a feature that stays on.
    expect([...parseFeatures("shell_tool true")]).toEqual([["shell_tool", true]]);
    for (const row of [
      "--flag  stable  true",
      "  shell_tool  stable  true",
      "\u00e9t\u00e9  new  true",
    ]) {
      expect(() => parseFeatures(`${LISTED}\n${row}`), row).toThrow("without a name");
    }
    // None at all is no list: nothing could be switched off.
    for (const none of ["", "shell_tool  on"]) expect(() => parseFeatures(none)).toThrow();
    for (const bad of ["", "{}", "[{}]", "[null]"]) expect(() => parseServers(bad)).toThrow();
  });

  const SETTINGS = ["-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"];

  it("switches off every feature but the one MCP needs, and every server by name", () => {
    const listed = [
      { name: 'a "b"', transport: { type: "stdio", command: "x", env: { KEY: "s3cret" } } },
      { name: "c", transport: { type: "streamable_http", url: "https://c.example" } },
      { name: "d", transport: { type: "new_kind" } },
    ];
    const limits = codexLimits(parseFeatures(LISTED).keys(), serversOff(JSON.stringify(listed)));
    expect(limits.features).toEqual({
      apps: false,
      shell_tool: false,
      pets: false,
      tool_call_mcp_elicitation: true,
    });
    expect(limitArguments(limits)).toEqual([
      ...["--disable", "apps", "--disable", "shell_tool", "--disable", "pets"],
      ...["--enable", "tool_call_mcp_elicitation"],
      "-c",
      'mcp_servers={"a \\"b\\""={enabled=false,command="/none.invalid/none"},' +
        '"c"={enabled=false,url="https://none.invalid/"},"d"={enabled=false}}',
      ...SETTINGS,
    ]);
    expect(limitArguments({ features: {}, mcp_servers: {} })).toEqual(SETTINGS);
  });

  const KEPT = "tool_call_mcp_elicitation";
  const holds = (on: object, over: Partial<CodexInEffect> = {}) =>
    limitsHold({
      features: new Map(Object.entries({ [KEPT]: true, apps: false, ...on })),
      servers: new Map([["a", false]]),
      config: { web_search: "disabled", project_doc_max_bytes: 0 },
      decidedElsewhere: new Map(),
      saysWhoDecided: true,
      ...over,
    });

  it("takes a feature that Codex keeps on by itself, also one it has never heard of", () => {
    expect(holds({})).toBe(true);
    expect(holds({ pets: true, new_in_this_release: true })).toBe(true);
    expect(holds({ hooks: true })).toBe(true);
    const features = new Map([
      [KEPT, true],
      ["pets", true],
      ["quiet", false],
      ["new_in_this_release", true],
    ]);
    expect(leftOn(features)).toEqual(["new_in_this_release"]);
  });

  it("does not take one that a setting turned on, whatever the setting calls it", () => {
    const by = (name: string, on = true) => ({ decidedElsewhere: new Map([[name, on]]) });
    expect(holds({ apps: true }, by("apps"))).toBe(false);
    expect(holds({ new_one: true }, by("new_one"))).toBe(false);
    expect(holds({ new_one: true }, by("new_one.enabled"))).toBe(false);
    // `memory_tool` is an old name that Codex takes and lists as `memories`.
    expect(holds({ memories: true }, by("memory_tool"))).toBe(false);
    // About another feature, about none that is on, or about a harmless one.
    expect(holds({ new_one: true }, by("apps"))).toBe(true);
    expect(holds({}, by("memory_tool"))).toBe(true);
    expect(holds({ pets: true }, by("pets"))).toBe(true);
    // Left in a config from an older Codex, and switched off there.
    expect(holds({ new_one: true }, by("gone_long_ago", false))).toBe(true);
  });

  it("goes by what a feature does when Codex cannot say who turned it on", () => {
    const unsaid = { saysWhoDecided: false };
    expect(holds({ new_one: true }, unsaid)).toBe(true);
    expect(holds({ shell_tool: true }, unsaid)).toBe(false);
    // What it did say still counts.
    const decidedElsewhere = new Map([["new_one", true]]);
    expect(holds({ new_one: true }, { ...unsaid, decidedElsewhere })).toBe(false);
  });

  it("needs the servers and web search off, and the feature MCP needs not switched off", () => {
    expect(holds({}, { servers: new Map([["a", true]]) })).toBe(false);
    const config = (over: object) => ({
      config: { web_search: "disabled", project_doc_max_bytes: 0, ...over },
    });
    expect(holds({}, config({ web_search: "live" }))).toBe(false);
    expect(holds({}, config({ web_search: undefined }))).toBe(false);
    expect(holds({}, config({ project_doc_max_bytes: 32_768 }))).toBe(false);
    expect(holds({}, config({ project_doc_max_bytes: undefined }))).toBe(true);
    // Codex lists some it has made permanent as off.
    expect(holds({ [KEPT]: false })).toBe(true);
    expect(holds({ [KEPT]: false }, { decidedElsewhere: new Map([[KEPT, false]]) })).toBe(false);
  });

  it("refuses a version for being old, never for being new", () => {
    for (const old of ["0.164.2", "0.99.0", "0.100.0-alpha.3"]) {
      expect(isTooOldCodex(`codex-cli ${old}\n`), old).toBe(true);
    }
    for (const fine of ["0.165.0", "0.181.0-alpha.34", "0.999.0", "1.0.0", "12.3.4", "0.0.0"]) {
      expect(isTooOldCodex(`codex-cli ${fine}`), fine).toBe(false);
    }
    expect(isTooOldCodex("Codex, next edition")).toBe(false);
    for (const said of ["codex 0.150.0", "A new version is out!\ncodex-cli v0.150.0"]) {
      expect(isTooOldCodex(said), said).toBe(true);
    }
  });

  it("passes on how Codex signs in, and none of its other settings", () => {
    const env = codexEnv({
      PATH: "/bin",
      CODEX_HOME: "/c",
      CODEX_API_KEY: "k",
      CODEX_PATH: "/elsewhere",
      CODEX_CONFIG: "{}",
      CODEX_EXEC_SERVER_URL: "ws://x",
      INITIAL_AGENT_MODE: "full-access",
      no_proxy: "corp",
    });
    expect(env).toMatchObject({
      PATH: "/bin",
      CODEX_HOME: "/c",
      CODEX_API_KEY: "k",
      CODEX_EXEC_SERVER_URL: "none",
    });
    for (const gone of ["CODEX_PATH", "CODEX_CONFIG", "INITIAL_AGENT_MODE"]) {
      expect(env).not.toHaveProperty(gone);
    }
    expect(env.no_proxy).toMatch(/^corp,.*127\.0\.0\.1/);
  });
});

/** A stand-in `codex` command line. It answers as told, limits applied or not. */
describe.skipIf(process.platform === "win32")("before Codex is started", () => {
  let dir: string;
  const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const says = JSON.parse(fs.readFileSync(path.join(__dirname, "says.json"), "utf8"));
if (args[0] === "--version") { console.log(says.version); process.exit(0); }
const limited = args.includes("-c") && !says.ignoresLimits;
const off = args.includes("--disable") && args[args.indexOf("--disable") + 1] === "shell_tool";
const plugin = says.plugin && (says.pins?.plugins || args[args.indexOf("plugins") - 1] !== "--disable");
// The config has no such server, so its entry has to say what it is.
const named = args.find((arg) => arg.includes('"from-plugin"='));
const field = says.plugin === "stdio" ? "command" : "url";
if (named && !named.includes('"from-plugin"={enabled=false,' + field + "=")) process.exit(1);
if (args.includes("app-server")) {
  if (says.noAnswer) process.exit(0);
  process.stdout.write('Update available!\\n{"id":1,"result":{}}\\n{"method":"other"}\\n');
  const web_search = says.webSearch ?? (limited ? "disabled" : "cached");
  const config = { web_search, project_doc_max_bytes: limited ? 0 : 32768, features: says.set ?? {} };
  const origins = { "features.shell_tool": { name: { type: says.ignoresLimits ? "user" : "sessionFlags" } } };
  for (const [name, value] of Object.entries(says.set ?? {})) {
    const inner = typeof value === "object" ? "." + Object.keys(value)[0] : "";
    origins["features." + name + inner] = { name: { type: "user" } };
  }
  const line = JSON.stringify({ id: 2, result: { config, origins } }) + "\\n";
  const second = says.noRequirements
    ? { id: 3, error: { code: -32600 } }
    : { id: 3, result: { requirements: says.pins ? { featureRequirements: says.pins } : null } };
  // In two pieces, and gone only once its input ends, as the real one.
  process.stdout.write(line.slice(0, 20));
  setTimeout(() => process.stdout.write(line.slice(20) + JSON.stringify(second) + "\\n"), 20);
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
} else if (args.includes("features")) {
  if (says.listsNothing) process.exit(0);
  console.log("shell_tool  stable  " + (says.ignoresLimits || !off));
  console.log("tool_call_mcp_elicitation  stable  true");
  if (says.plugin) console.log("plugins  stable  " + plugin);
  for (const name of says.keepsOn ?? []) console.log(name + "  stable  true");
} else {
  if (says.broken) { console.error("bad config: secret-value"); process.exit(1); }
  const enabled = !limited || fs.existsSync(path.join(__dirname, "added"));
  const servers = [{ name: "notes", enabled }];
  if (plugin || named) {
    const transport = { type: field === "url" ? "streamable_http" : "stdio" };
    servers.push({ name: "from-plugin", enabled: !named || !!says.pluginStays, transport });
  }
  console.log(JSON.stringify(servers));
}
`;
  const says = (over: object = {}) =>
    fs.writeFileSync(
      path.join(dir, "says.json"),
      JSON.stringify({ version: "codex-cli 0.179.0", ...over }),
    );
  const launch = () => {
    const bridge = path.join(dir, "bridge.js");
    const ctx = { workdir: dir, env: { ...process.env } } as AcpSpawnContext;
    return createCodexAdapter({ bridge }).resolveLaunch(ctx, new AbortController().signal);
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-codex-"));
    fs.writeFileSync(path.join(dir, "codex"), FAKE, { mode: 0o755 });
    vi.stubEnv("PATH", dir);
    vi.stubEnv("CODEX_HOME", path.join(dir, "home"));
    says();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts the bridge with the limits Codex said it keeps", async () => {
    const found = await launch();
    if (!found.ok) throw new Error(found.detail);
    expect(found).toMatchObject({
      command: process.execPath,
      args: [path.join(dir, "bridge.js")],
      version: "0.179.0",
      env: { CODEX_PATH: path.join(dir, "codex"), INITIAL_AGENT_MODE: "read-only" },
    });
    expect(JSON.parse(found.env.CODEX_CONFIG ?? "")).toMatchObject({
      features: { shell_tool: false },
      mcp_servers: { notes: { enabled: false } },
      web_search: "disabled",
    });
    expect(await found.recheck?.()).toBeNull();
    fs.writeFileSync(path.join(dir, "added"), "");
    expect(await found.recheck?.()).toMatchObject({ code: "config-conflict" });
    says({ broken: true });
    expect(await found.recheck?.()).toMatchObject({ code: "config-unreadable" });
  });

  it("does not start one a stronger setting gives web search", async () => {
    says({ webSearch: "live" });
    expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
    says({ noAnswer: true });
    expect(await launch()).toMatchObject({ ok: false, code: "config-unreadable" });
  });

  it("looks for the environments file where Codex would", async () => {
    vi.stubEnv("CODEX_HOME", "sub");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "environments.toml"), "");
    expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
  });

  it("does not start one whose limits a stronger setting undoes", async () => {
    says({ ignoresLimits: true });
    expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
    says();
    fs.mkdirSync(path.join(dir, "home"));
    fs.writeFileSync(path.join(dir, "home", "environments.toml"), "");
    expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
  });

  it("starts a version nobody has tested, with a feature nobody has heard of", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    says({ version: "codex-cli 1.7.0-alpha.2", keepsOn: ["only_told_once"] });
    const found = await launch();
    if (!found.ok) throw new Error(found.detail);
    expect(found.version).toBe("1.7.0-alpha.2");
    expect(JSON.parse(found.env.CODEX_CONFIG ?? "").features).toEqual({
      shell_tool: false,
      tool_call_mcp_elicitation: true,
      only_told_once: false,
    });
    expect(await found.recheck?.()).toBeNull();
    const lines = log.mock.calls.filter(([line]) => String(line).includes("only_told_once"));
    expect(lines).toHaveLength(1);
    // One that cannot say what a company pins starts too.
    says({ version: "codex-cli 1.7.0", keepsOn: ["brand_new"], noRequirements: true });
    expect(await launch()).toMatchObject({ ok: true });
    log.mockRestore();
  });

  it("starts one with a plugin that brings its own server, and switches both off", async () => {
    for (const [plugin, nowhere] of [
      ["http", { url: "https://none.invalid/" }],
      ["stdio", { command: "/none.invalid/none" }],
    ] as const) {
      says({ plugin });
      const found = await launch();
      if (!found.ok) throw new Error(found.detail);
      expect(JSON.parse(found.env.CODEX_CONFIG ?? "")).toMatchObject({
        features: { plugins: false },
        mcp_servers: { notes: { enabled: false }, "from-plugin": { enabled: false, ...nowhere } },
      });
    }
  });

  it("does not start one whose plugin stays on, or whose plugin's server does", async () => {
    for (const how of [{ pins: { plugins: true } }, { pluginStays: true }]) {
      says({ plugin: true, ...how });
      expect(await launch(), JSON.stringify(how)).toMatchObject({
        ok: false,
        code: "config-conflict",
      });
    }
  });

  it("starts one whose config has a dead name switched off, not one switched on", async () => {
    says({ keepsOn: ["brand_new"], set: { dead_name: false } });
    expect(await launch()).toMatchObject({ ok: true });
    for (const set of [{ dead_name: true }, { brand_new: true }, { brand_new: { depth: 2 } }]) {
      says({ keepsOn: ["brand_new"], set });
      expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
      // Also when it does not answer about pins.
      says({ keepsOn: ["brand_new"], set, noRequirements: true });
      expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
    }
  });

  it("does not start one whose unknown feature a company pins, or that lists none", async () => {
    says({ keepsOn: ["brand_new"], pins: { brand_new: true } });
    expect(await launch()).toMatchObject({ ok: false, code: "config-conflict" });
    says({ listsNothing: true });
    expect(await launch()).toMatchObject({ ok: false, code: "config-unreadable" });
  });

  it("does not start one that is too old, or missing", async () => {
    says({ version: "codex-cli 0.164.0" });
    expect(await launch()).toMatchObject({ ok: false, code: "unsupported-version" });
    fs.rmSync(path.join(dir, "codex"));
    expect(await launch()).toMatchObject({ ok: false, code: "cli-missing" });
  });

  it("does not repeat what Codex printed about a config it cannot read", async () => {
    says({ broken: true });
    const found = await launch();
    expect(found).toMatchObject({ ok: false, code: "config-unreadable" });
    expect(JSON.stringify(found)).not.toContain("secret-value");
  });
});
