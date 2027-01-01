/**
 * `tandem setup --apply --target=opencode` and the uninstall clean-up, run as a
 * user runs them, against a home folder of their own (#2764).
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI = path.resolve(__dirname, "../../src/cli/index.ts");
let home: string;
let folder: string;
let plugin: string;
let config: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tandem-ocw-")));
  folder = path.join(home, ".config", "opencode");
  config = path.join(folder, "opencode.json");
  plugin = path.join(folder, "plugins", "tandem-wake.js");
  mkdirSync(folder, { recursive: true });
  writeFileSync(config, "{}");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function tandem(...args: string[]) {
  const { XDG_CONFIG_HOME: _c, OPENCODE_CONFIG_DIR: _d, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], {
    encoding: "utf-8",
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      TANDEM_CLIENT_CONFIG_HOME: home,
      TANDEM_APP_DATA_DIR: path.join(home, "tandem-data"),
    },
  });
  return { code: run.status, out: run.stdout + run.stderr };
}
const setup = (...more: string[]) => tandem("setup", "--apply", "--target=opencode", ...more);
const entry = () => JSON.parse(readFileSync(config, "utf-8")).mcp?.tandem;

describe("tandem setup --apply --target=opencode", () => {
  it("adds the plugin, and --without-opencode-wake takes it away but keeps the entry", () => {
    const added = setup();
    expect(added).toMatchObject({ code: 0, out: expect.stringContaining("Added a plugin") });
    expect(readFileSync(plugin, "utf-8")).toContain('"ws://127.0.0.1:3479/api/wake?for=opencode"');
    expect(entry()).toBeDefined();

    const removed = setup("--without-opencode-wake");
    expect(removed).toMatchObject({
      code: 0,
      out: expect.stringContaining("Removed the OpenCode"),
    });
    expect(existsSync(plugin)).toBe(false);
    expect(entry()).toBeDefined();

    // The command doctor recommends must not bring it back.
    expect(setup().out).toContain("Left out the OpenCode wake plugin");
    expect(existsSync(plugin)).toBe(false);
    setup("--with-opencode-wake");
    expect(existsSync(plugin)).toBe(true);
    expect(setup("--with-opencode-wake", "--without-opencode-wake")).toMatchObject({
      code: 1,
      out: expect.stringContaining("mutually exclusive"),
    });
    expect(existsSync(plugin)).toBe(true);
  }, 120_000);

  it("fails when the removal the user asked for did not happen", () => {
    mkdirSync(path.dirname(plugin));
    writeFileSync(plugin, "someone else's");
    expect(setup("--without-opencode-wake")).toMatchObject({
      code: 1,
      out: expect.stringContaining("Could not remove the OpenCode wake plugin"),
    });
    expect(readFileSync(plugin, "utf-8")).toBe("someone else's");
    expect(entry()).toBeDefined();
  }, 60_000);

  it("adds the plugin when the entry has to be added by hand, but not to a switched-off one", () => {
    writeFileSync(config, '{ // mine\n "theme": "x" }');
    setup();
    expect(existsSync(plugin)).toBe(true);
    rmSync(plugin);
    writeFileSync(config, JSON.stringify({ mcp: { tandem: { enabled: false } } }));
    expect(setup().code).toBe(0);
    expect(existsSync(plugin)).toBe(false);
  }, 60_000);
});

// Elsewhere the clean-up also reaches this computer's own registry or keychain.
describe.runIf(process.platform === "linux")("tandem --uninstall-scrub", () => {
  it("removes the plugin even when the entry is already gone", () => {
    setup();
    rmSync(config);
    expect(tandem("--uninstall-scrub").out).toContain("tandem-wake.js");
    expect(existsSync(plugin)).toBe(false);
  }, 60_000);
});

describe("tandem setup with an argument it doesn't know", () => {
  it("names it and writes nothing", () => {
    expect(tandem("setup", "--apply", "--targets=codex")).toMatchObject({
      code: 1,
      out: expect.stringContaining('"--targets=codex"'),
    });
    expect(readFileSync(config, "utf-8")).toBe("{}");
  }, 60_000);

  it("but takes the client's name after a space, and sets up only that one", () => {
    mkdirSync(path.join(home, ".claude"));
    expect(tandem("setup", "--apply", "--target", "opencode").code).toBe(0);
    expect(entry()).toBeDefined();
    expect(existsSync(path.join(home, ".claude.json"))).toBe(false);
  }, 60_000);
});
