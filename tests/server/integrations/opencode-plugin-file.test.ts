/** Installing, checking and removing the OpenCode wake plugin (#2764). */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkOpencodePluginOutcome } from "../../../src/cli/doctor-opencode.js";
import { readOpencodePluginSource } from "../../../src/cli/opencode-plugin-source.js";
import { applyOtherClientItem } from "../../../src/server/integrations/apply-item.js";
import {
  forgetOpencodePluginOff,
  installOpencodePlugin,
  removeOpencodePlugin,
  scrubOpencodePlugin,
  switchOffOpencodePlugin,
} from "../../../src/server/integrations/opencode-plugin-file.js";
import {
  inspectOpencodePlugin,
  loopbackPort,
  opencodePluginOffPath,
  opencodePluginPath,
} from "../../../src/server/integrations/opencode-plugin-read.js";
import { opencodeConfigTarget } from "../../../src/shared/integrations/client-config-paths.js";
import type { OpenCodeIntegration } from "../../../src/shared/integrations/contract.js";

const wake = vi.hoisted(() => ({ url: null as string | null }));
vi.mock("../../../src/server/events/wake-socket.js", async (original) => ({
  ...(await original<object>()),
  getWakeEndpoint: () => wake.url,
}));

const PORT = 3479;
const OLD = "// Tandem wake plugin, version 0. Old.\n";
const NEWER = "// Tandem wake plugin, version 99. New.\n";
let home: string;
let config: string;
let file: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "tandem-ocp-")));
  config = opencodeConfigTarget({ homeOverride: home }).path;
  file = opencodePluginPath(config);
  mkdirSync(path.dirname(config), { recursive: true });
  wake.url = `ws://127.0.0.1:${PORT}/api/wake`;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const put = (text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = () => readFileSync(file, "utf-8");
const state = (port = PORT) => inspectOpencodePlugin(config, port).state;

describe("loopbackPort", () => {
  it.each([
    ["http://127.0.0.1:3479", 3479],
    ["http://127.0.0.1:3479/mcp", 3479],
    ["ws://127.0.0.1:4100/api/wake", 4100],
    ["http://192.168.1.4:3479/mcp", null],
    ["http://127.0.0.1:3479@evil.example/mcp", null],
    ["http://127.0.0.1.evil.example:3479/mcp", null],
    ['ws://127.0.0.1:3479"; evil()', null],
    ["http://127.0.0.1:0/mcp", null],
    ["http://127.0.0.1:70000/mcp", null],
    ["ws://[::1]:3479/api/wake", null],
    [null, null],
  ])("%s", (address, port) => expect(loopbackPort(address)).toBe(port));
});

describe("install", () => {
  it("writes the shipped file with this Tandem's port, private to the user", async () => {
    expect(await installOpencodePlugin(config, 4100)).toEqual({ result: "installed" });
    expect(read()).toBe(readOpencodePluginSource().replace("127.0.0.1:3479", "127.0.0.1:4100"));
    expect(readdirSync(path.dirname(file))).toEqual(["tandem-wake.js"]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
    expect(state(4100)).toBe("current");
    expect(state(PORT)).toBe("changed");
  });

  it.each([
    ["an older version", OLD],
    ["this version with another address", () => readOpencodePluginSource().replace("3479", "4100")],
  ])("replaces %s", async (_what, text) => {
    put(typeof text === "string" ? text : text());
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "installed" });
    expect(state()).toBe("current");
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "unchanged" });
  });

  it("keeps a newer version, and says so when it names another address", async () => {
    put(NEWER);
    expect((await installOpencodePlugin(config, PORT)).result).toBe("left");
    const good = `${NEWER}const WAKE_URL = "ws://127.0.0.1:${PORT}/api/wake?for=opencode";\n`;
    put(good);
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "unchanged" });
    expect(read()).toBe(good);
  });

  it("throws, and leaves no temp file, when the folder can't be written", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    put(OLD);
    chmodSync(path.dirname(file), 0o500);
    await expect(installOpencodePlugin(config, PORT)).rejects.toThrow();
    chmodSync(path.dirname(file), 0o700);
    expect(readdirSync(path.dirname(file))).toEqual(["tandem-wake.js"]);
  });
});

describe("what is not Tandem's is never written or removed", () => {
  const both = async () => [
    (await installOpencodePlugin(config, PORT)).result,
    (await removeOpencodePlugin(config)).result,
  ];

  it("the user's own file of that name", async () => {
    put("export default {};\n");
    expect(await both()).toEqual(["left", "left"]);
    expect(read()).toBe("export default {};\n");
  });

  it("a folder of that name", async () => {
    mkdirSync(file, { recursive: true });
    expect(await both()).toEqual(["left", "left"]);
  });

  it
    .skipIf(process.platform === "win32")
    .each(["the file", "the plugins folder", "OpenCode's folder"])(
    "a link at %s",
    async (where) => {
      const real = path.join(home, "elsewhere");
      mkdirSync(path.join(real, "plugins"), { recursive: true });
      if (where === "the file") {
        writeFileSync(path.join(real, "x.js"), OLD);
        mkdirSync(path.dirname(file));
        symlinkSync(path.join(real, "x.js"), file);
      } else if (where === "the plugins folder") {
        writeFileSync(path.join(real, "tandem-wake.js"), OLD);
        symlinkSync(real, path.dirname(file));
      } else {
        writeFileSync(path.join(real, "plugins", "tandem-wake.js"), OLD);
        rmSync(path.dirname(config), { recursive: true });
        symlinkSync(real, path.dirname(config));
      }
      expect(state()).toBe("refused");
      expect(await both()).toEqual(["left", "left"]);
      expect(read()).toBe(OLD);
    },
  );

  it("a network path, before the disk is touched", async () => {
    // Forward slashes, so that every platform splits it as the path it is.
    const unc = "//server/share/opencode/opencode.json";
    expect(inspectOpencodePlugin(unc, PORT).state).toBe("refused");
    expect((await removeOpencodePlugin(unc)).result).toBe("left");
  });
});

describe("remove", () => {
  it.each([OLD, NEWER])("deletes our file whatever its version", async (text) => {
    put(text);
    expect(await removeOpencodePlugin(config)).toEqual({ result: "removed" });
    expect(existsSync(file)).toBe(false);
    expect(await removeOpencodePlugin(config)).toEqual({ result: "unchanged" });
  });

  it("the uninstall scrub removes it without a config, and warns about a file it leaves", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    put(OLD);
    expect(await scrubOpencodePlugin(logger, home)).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(logger.info).toHaveBeenCalledTimes(1);
    put("mine");
    expect(await scrubOpencodePlugin(logger, home)).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("switched off", () => {
  const off = () => opencodePluginOffPath(config);

  it("stays out of later setups until the user asks for it", async () => {
    await installOpencodePlugin(config, PORT);
    expect(await switchOffOpencodePlugin(config)).toEqual({ result: "removed" });
    expect(await switchOffOpencodePlugin(config)).toEqual({ result: "unchanged" });
    expect(readdirSync(path.dirname(file))).toEqual(["tandem-wake.off"]);
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "off" });
    expect(existsSync(file)).toBe(false);
    await forgetOpencodePluginOff(config);
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "installed" });
  });

  it("honours a plugin the user renamed, as its first lines say to", async () => {
    await installOpencodePlugin(config, PORT);
    expect(read().slice(0, 900)).toContain("rename this file to tandem-wake.off");
    renameSync(file, off());
    expect(await installOpencodePlugin(config, PORT)).toEqual({ result: "off" });
  });

  it("is forgotten when OpenCode is disconnected or Tandem uninstalled", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    for (const clean of [
      () => removeOpencodePlugin(config),
      () => scrubOpencodePlugin(logger, home),
    ]) {
      await switchOffOpencodePlugin(config);
      await clean();
      expect(readdirSync(path.dirname(file))).toEqual([]);
    }
  });

  it("leaves no note beside a file that is not Tandem's", async () => {
    put("mine");
    expect((await switchOffOpencodePlugin(config)).result).toBe("left");
    expect(readdirSync(path.dirname(file))).toEqual(["tandem-wake.js"]);
  });
});

describe("the setup wizard's apply", () => {
  const entry = { id: "oc", kind: "opencode", url: `http://127.0.0.1:${PORT}/mcp` };
  const apply = (over = {}, remove = false) =>
    applyOtherClientItem(
      { ...entry, ...over } as OpenCodeIntegration,
      config,
      undefined,
      remove,
      false,
    );

  it("adds the plugin with the server's own port, and removal takes it away", async () => {
    expect(await apply()).toEqual({ id: "oc", status: "applied", wakePlugin: "installed" });
    expect(state()).toBe("current");
    expect(await apply({}, true)).toEqual({ id: "oc", status: "applied" });
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ["an entry for another computer", { url: "http://192.168.1.4:3479/mcp" }, undefined],
    ["an entry for another port", { url: "http://127.0.0.1:4100/mcp" }, undefined],
    ["a server with no wake address", {}, null],
  ])("adds nothing for %s", async (_what, over, url) => {
    if (url === null) wake.url = null;
    expect(await apply(over)).toMatchObject({ status: "applied", wakePlugin: "failed" });
    expect(existsSync(file)).toBe(false);
  });

  it("says so when the user has switched the plugin off", async () => {
    await switchOffOpencodePlugin(config);
    expect(await apply()).toMatchObject({ status: "applied", wakePlugin: "off" });
    expect(existsSync(file)).toBe(false);
  });

  it("adds nothing while the user keeps the entry switched off", async () => {
    writeFileSync(config, JSON.stringify({ mcp: { tandem: { enabled: false } } }));
    expect(await apply()).toEqual({ id: "oc", status: "applied", switchedOff: true });
    expect(existsSync(file)).toBe(false);
  });

  it("stays applied when the plugin can't be added", async () => {
    put("mine");
    expect(await apply()).toMatchObject({ status: "applied", wakePlugin: "failed" });
  });

  it("removes the plugin even when the config must be edited by hand", async () => {
    put(OLD);
    writeFileSync(config, '{ // mine\n "mcp": { "tandem": { "type": "remote", "url": "x" } } }');
    await expect(apply({}, true)).rejects.toThrow(/remove its "tandem"/);
    expect(existsSync(file)).toBe(false);
  });
});

describe("the desktop and npm packages", () => {
  it("carry the plugin where the server looks for it", () => {
    const root = path.resolve(__dirname, "../../..");
    const json = (name: string) => JSON.parse(readFileSync(path.join(root, name), "utf-8"));
    const folder = "opencode-plugin/";
    expect(json("package.json").files).toContain(folder);
    expect(json("src-tauri/tauri.conf.json").bundle.resources[`../${folder}`]).toBe(folder);
  });
});

describe("doctor", () => {
  const check = () => checkOpencodePluginOutcome(PORT, home);
  const connect = () =>
    writeFileSync(config, JSON.stringify({ mcp: { tandem: { type: "remote", url: "x" } } }));

  it("is silent for an OpenCode that Tandem was never set up in", () => {
    expect(check()).toBeNull();
  });
  it("passes when it is left out or current", async () => {
    connect();
    expect(check()).toMatchObject({ status: "pass", data: { state: "missing" } });
    await installOpencodePlugin(config, PORT);
    expect(check()).toMatchObject({ status: "pass", data: { state: "current" } });
  });
  it.each([
    ["older", OLD],
    ["newer", NEWER],
    ["not-ours", "mine"],
  ])("warns with a fix when it is %s", (found, text) => {
    put(text);
    expect(check()).toMatchObject({
      status: "warn",
      data: { state: found },
      fix: expect.stringContaining("tandem setup --apply --target=opencode"),
    });
  });
});
