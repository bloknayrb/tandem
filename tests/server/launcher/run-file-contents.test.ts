import { afterEach, describe, expect, it, vi } from "vitest";
import { runFileText } from "../../../src/server/launcher/run-file-value.js";
import type { PluginListLookup } from "../../../src/server/launcher/run-files.js";

const reads = vi.hoisted(() => ({ gate: Promise.resolve(), calls: 0 }));
vi.mock(import("../../../src/server/launcher/run-files.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    collectTandemPluginKeys: async (opts) => {
      reads.calls++;
      await reads.gate;
      return [...(opts.installed ?? [])];
    },
  };
});
const { runFileContents } = await import("../../../src/server/launcher/run-file-contents.js");

const MCP = { mcpServers: {} };
const contents = (installedLookup: Promise<PluginListLookup>) =>
  runFileContents({ installedLookup, mcpValue: MCP, env: {}, cwd: "/x", settingsHome: undefined });

afterEach(() => {
  reads.gate = Promise.resolve();
  reads.calls = 0;
});

describe("the run files' contents (#2440)", () => {
  it("holds the MCP file, and so the owner handle, until the settings reads are done", async () => {
    let open = () => {};
    reads.gate = new Promise<void>((r) => {
      open = r;
    });
    const c = contents(Promise.resolve({ ok: true, keys: ["tandem@synced"], dropped: 0 }));
    let mcpReady = false;
    const mcp = c.mcp.ready().then((v) => {
      mcpReady = true;
      return v;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(mcpReady).toBe(false);
    open();
    expect(await mcp).toBe(MCP);
    const settings = await c.settings.ready();
    expect(settings).toEqual({ enabledPlugins: { "tandem@synced": false } });
    expect(reads.calls).toBe(1);
    expect(c.texts()).toEqual({
      mcpConfigText: runFileText(MCP),
      settingsText: runFileText(settings),
    });
  });

  it("refuses to name texts nothing was written from", () => {
    const c = contents(Promise.resolve({ ok: true, keys: [], dropped: 0 }));
    expect(() => c.texts()).toThrow("never written");
  });
});
