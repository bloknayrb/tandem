import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyCodexConfig,
  removeCodexTandemEntry,
} from "../../../src/server/integrations/codex-config.js";
import { codexConfigTarget } from "../../../src/shared/integrations/client-config-paths.js";
import { codexEntryLines } from "../../../src/shared/integrations/codex-entry-lines.js";

const URL = "http://127.0.0.1:3479/mcp";
const USER = '# mine\nmodel = "x"\n\n[mcp_servers.other.env]\nKEY = "s3cret"\n';

describe("Codex's config.toml", () => {
  let tmpRoot: string;
  let configPath: string;
  let opts: { appDataDir: string };

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-codex-config-"));
    configPath = path.join(tmpRoot, ".codex", "config.toml");
    opts = { appDataDir: path.join(tmpRoot, "appdata") };
    fs.mkdirSync(path.dirname(configPath));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const read = () => fs.readFileSync(configPath, "utf8");
  const write = (text: string) => fs.writeFileSync(configPath, text);
  const leftovers = () =>
    fs.readdirSync(path.dirname(configPath)).filter((name) => name !== "config.toml");

  it("adds the entry, keeps a backup of the exact bytes, and takes it out again", async () => {
    write(USER);
    const added = await applyCodexConfig(configPath, URL, opts);
    expect(read()).toBe(`${USER}\n${codexEntryLines(URL)}`);
    expect(added).toMatchObject({ changed: true, entry: { url: URL, asksBefore: [] } });
    expect(fs.readFileSync(added.backupPath as string, "utf8")).toBe(USER);

    expect((await applyCodexConfig(configPath, URL, opts)).changed).toBe(false);
    expect((await removeCodexTandemEntry(configPath, opts)).changed).toBe(true);
    expect(read()).toBe(USER);
    expect(leftovers()).toEqual([]);
  });

  it("creates the file, but never Codex's folder", async () => {
    expect((await applyCodexConfig(configPath, URL, opts)).changed).toBe(true);
    expect(read()).toBe(codexEntryLines(URL));

    const absent = path.join(tmpRoot, "no-codex", "config.toml");
    await expect(applyCodexConfig(absent, URL, opts)).rejects.toThrow();
    expect(fs.existsSync(path.dirname(absent))).toBe(false);
  });

  it.each([
    ["invalid TOML", 'KEY = "s3cret"\nbroken = = 1\n', "CONFIG_MALFORMED"],
    [
      "another server at our name",
      '[mcp_servers.tandem]\nurl = "https://s3cret.example"\n',
      "CONFIG_MANUAL_EDIT",
    ],
  ])("leaves %s alone, and doesn't repeat what it says", async (_name, text, reason) => {
    write(text);
    const err = await applyCodexConfig(configPath, URL, opts).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err).toMatchObject({ reason });
    expect(`${err?.message}${err?.stack}${String(err?.cause)}`).not.toContain("s3cret");
    expect(read()).toBe(text);
  });

  it("names a removal it can't make as its own refusal", async () => {
    write(`mcp_servers.tandem.url = "${URL}"\n`);
    await expect(removeCodexTandemEntry(configPath, opts)).rejects.toMatchObject({
      reason: "CONFIG_MANUAL_REMOVE",
    });
  });

  it.skipIf(process.platform === "win32")(
    "won't write through a linked file or folder",
    async () => {
      const real = path.join(tmpRoot, "dotfiles");
      fs.mkdirSync(real);
      fs.writeFileSync(path.join(real, "config.toml"), USER);
      fs.symlinkSync(path.join(real, "config.toml"), configPath);
      await expect(applyCodexConfig(configPath, URL, opts)).rejects.toMatchObject({
        reason: "symlink",
      });

      const linkedHome = path.join(tmpRoot, "linked");
      fs.symlinkSync(real, linkedHome);
      await expect(
        applyCodexConfig(path.join(linkedHome, "config.toml"), URL, opts),
      ).rejects.toMatchObject({ reason: "symlink" });
      expect(fs.readFileSync(path.join(real, "config.toml"), "utf8")).toBe(USER);
    },
  );

  /** Codex saves the file each time Tandem is about to look at it once more. */
  function codexSaves(times: number): void {
    const original = fs.readFileSync;
    let reads = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof original>) => {
      if (args[0] === configPath && ++reads % 2 === 0 && reads / 2 <= times) {
        fs.appendFileSync(configPath, `saved_${reads} = true\n`);
      }
      return original(...args);
    }) as typeof original);
  }

  it("starts over when Codex saves in between, and keeps both changes", async () => {
    write("a = 1\n");
    codexSaves(1);
    await applyCodexConfig(configPath, URL, opts);
    vi.restoreAllMocks();
    expect(read()).toBe(`a = 1\nsaved_2 = true\n\n${codexEntryLines(URL)}`);
  });

  it("gives up after a second change, leaving Codex's version", async () => {
    write("a = 1\n");
    codexSaves(2);
    await expect(applyCodexConfig(configPath, URL, opts)).rejects.toThrow(/changed while/);
    vi.restoreAllMocks();
    expect(read()).toBe("a = 1\nsaved_2 = true\nsaved_4 = true\n");
    expect(leftovers()).toEqual([]);
  });
});

describe("codexConfigTarget", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses CODEX_HOME, which a test home overrides", () => {
    const configured = path.resolve("/custom/codex");
    vi.stubEnv("CODEX_HOME", configured);
    expect(codexConfigTarget()).toEqual({
      screenInput: configured,
      path: path.join(configured, "config.toml"),
    });
    expect(codexConfigTarget({ homeOverride: "/home/t" }).path).toBe(
      path.join("/home/t", ".codex", "config.toml"),
    );
  });

  it("has no path for a relative CODEX_HOME", () => {
    expect(codexConfigTarget({ codexHomeOverride: "codex" }).path).toBeNull();
  });

  it("has no path when USERPROFILE is not the Windows account's folder", () => {
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("HOME", path.resolve("/elsewhere"));
    vi.stubEnv("USERPROFILE", path.resolve("/elsewhere"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      expect(codexConfigTarget()).toMatchObject({ path: null, unclear: "other-home" });
    } finally {
      platform.mockRestore();
    }
  });
});
