import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { leavesClaudeOut, parseTargetArgs, runSetup } from "../../../src/cli/setup.js";
import { codexSetupNotes } from "../../../src/cli/setup-codex.js";
import { scrubMcpConfigs } from "../../../src/cli/uninstall-scrub.js";
import {
  applyConfigWithToken,
  detectTargets,
  refreshAllMcpEntryBinaries,
} from "../../../src/server/integrations/apply.js";
import { applyFailure } from "../../../src/server/integrations/apply-item.js";
import {
  applyCodexConfig,
  detectCodexTargets,
} from "../../../src/server/integrations/codex-config.js";
import { readExistingTandemEntries } from "../../../src/server/integrations/existing-config.js";
import { codexEntryLines } from "../../../src/shared/integrations/codex-entry-lines.js";

const URL = "http://127.0.0.1:3479/mcp";
const CANARY = "sk-canary-7f3a";

describe("Codex in setup", () => {
  let home: string;
  let configPath: string;
  let said: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-codex-setup-"));
    configPath = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath));
    said = [];
    vi.spyOn(console, "error").mockImplementation((...args) => void said.push(args.join(" ")));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const write = (text: string) => fs.writeFileSync(configPath, text);
  const existing = async () =>
    (await readExistingTandemEntries({ homeOverride: home })).find(
      (i) => i.target.kind === "codex",
    );
  const scrub = async () => {
    const lines: string[] = [];
    const log = (line: string) => void lines.push(line);
    const failures = await scrubMcpConfigs(
      { info: log, warn: log, error: log, warnings: () => 0, close: async () => {} },
      () => detectCodexTargets({ homeOverride: home }),
    );
    return { failures, lines: lines.join("\n") };
  };

  describe("finding it", () => {
    it("needs Codex's folder, even with --force, because Tandem never makes it", () => {
      expect(detectTargets({ homeOverride: home })).toContainEqual({
        label: "Codex",
        configPath,
        kind: "codex",
      });
      fs.rmdirSync(path.dirname(configPath));
      expect(detectCodexTargets({ homeOverride: home })).toEqual([]);
      expect(detectCodexTargets({ homeOverride: home, force: true })).toEqual([]);
    });

    it("follows CODEX_HOME, and refuses a relative or network one", () => {
      expect(detectCodexTargets({ codexHomeOverride: path.dirname(configPath) })).toHaveLength(1);
      expect(detectCodexTargets({ codexHomeOverride: ".codex" })).toEqual([]);
      expect(detectCodexTargets({ codexHomeOverride: "\\\\attacker\\share" })).toEqual([]);
      expect(said.join("\n")).toContain("CODEX_HOME is a relative path");
    });

    it("tells the uninstall about a folder it could not look in", () => {
      const refused = vi.fn();
      for (const codexHomeOverride of [".codex", "\\\\attacker\\share"]) {
        detectCodexTargets({ codexHomeOverride }, refused);
      }
      expect(refused).toHaveBeenCalledTimes(2);
    });
  });

  describe("what the setup window is told", () => {
    it("no entry, then the one Tandem wrote", async () => {
      expect(await existing()).toEqual({
        target: { label: "Codex", configPath, kind: "codex" },
        status: "missing",
      });
      write(codexEntryLines(URL));
      expect(await existing()).toMatchObject({
        status: "ok",
        tandemEntry: { type: "http", url: URL },
        tandemValidation: { status: "valid" },
        codexPermissions: { asksBefore: [], hidden: [], editsWithoutAsking: false },
      });
    });

    it("a switched-off entry of the user's own that will stop to ask", async () => {
      write(`[mcp_servers.tandem]\nurl = "${URL}"\nenabled = false\n`);
      const install = await existing();
      expect(install).toMatchObject({ tandemDisabled: true });
      expect(install?.codexPermissions?.asksBefore).toContain("tandem_comment");
    });

    it.each([
      ["a command", '[mcp_servers.tandem]\ncommand = "npx"\n'],
      ["someone else's address", '[mcp_servers.tandem]\nurl = "https://example.com/mcp"\n'],
      ["neither", "[mcp_servers.tandem]\nenabled = true\n"],
    ])("an entry with %s is the user's to change", async (_name, text) => {
      write(text);
      expect(await existing()).toMatchObject({ manualEditFile: "config.toml" });
    });

    it.skipIf(process.platform === "win32")("a linked file is the user's to change", async () => {
      const real = path.join(home, "dotfiles.toml");
      fs.writeFileSync(real, "");
      fs.symlinkSync(real, configPath);
      expect(await existing()).toMatchObject({ status: "ok", manualEditFile: "config.toml" });
    });
  });

  it("uninstall takes the entry out, or names the file it can't edit", async () => {
    const mine = `[mcp_servers.other]\nurl = "https://example.com"\n`;
    write(mine);
    await applyCodexConfig(configPath, URL, { appDataDir: path.join(home, "app") });
    expect(await scrub()).toMatchObject({ failures: 0 });
    expect(fs.readFileSync(configPath, "utf8")).toBe(mine);
    expect((await scrub()).lines).toContain("no Tandem MCP entries");

    const inline = `mcp_servers = { tandem = { url = "${URL}" } }\n`;
    write(inline);
    expect((await scrub()).lines).toContain(`left ${configPath} as it was`);
    expect(fs.readFileSync(configPath, "utf8")).toBe(inline);
  });

  it("a token rotation and the start-up refresh leave the file alone", async () => {
    const text = codexEntryLines("http://127.0.0.1:4000/mcp");
    write(text);
    expect(await applyConfigWithToken("new", { homeOverride: home })).toMatchObject({
      updated: 0,
      errors: [],
      unconnected: [],
      tokenless: ["Codex"],
    });
    await refreshAllMcpEntryBinaries({ homeOverride: home });
    expect(fs.readFileSync(configPath, "utf8")).toBe(text);
  });

  it("a token rotation counts a Codex without Tandem as not connected", async () => {
    write('model = "x"\n');
    expect(await applyConfigWithToken("new", { homeOverride: home })).toMatchObject({
      unconnected: ["Codex"],
      tokenless: [],
    });
  });

  it("never repeats another server's key when the file has a mistake beside it", async () => {
    write(`[mcp_servers.other.env]\nKEY = "${CANARY}" oops\n`);
    const heard = [JSON.stringify(await existing()), (await scrub()).lines];
    const err = await applyCodexConfig(configPath, URL).catch((e: unknown) => e);
    heard.push(String(err), JSON.stringify(applyFailure("c", configPath, err)), ...said);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).cause).toBeUndefined();
    expect(heard.join("\n")).not.toContain(CANARY);
    expect(heard.join("\n")).toContain("not valid TOML");
  });

  describe("tandem setup --apply --target=codex", () => {
    beforeEach(() => {
      vi.stubEnv("TANDEM_CLIENT_CONFIG_HOME", home);
    });

    it("connects it, says what that allows, and leaves Claude alone", async () => {
      expect(parseTargetArgs(["--target=codex"])).toMatchObject({
        targets: ["codex"],
        unknown: [],
      });
      await runSetup({ apply: true, targets: ["codex"] });
      expect(fs.readFileSync(configPath, "utf8")).toBe(codexEntryLines(URL));
      expect(said.join("\n")).toContain("without asking");
      expect(said.join("\n")).not.toContain("Claude");
      expect(fs.readdirSync(home)).not.toContain(".claude");
    });

    it("says to start Codex once when its folder isn't there", async () => {
      fs.rmdirSync(path.dirname(configPath));
      await runSetup({ apply: true, targets: ["codex"] });
      expect(said.join("\n")).toContain("Start Codex once");
    });
  });

  describe.skipIf(process.platform === "win32")("a config.toml that is a link", () => {
    const link = (text: string) => {
      const real = path.join(home, "dotfiles.toml");
      fs.writeFileSync(real, text);
      fs.symlinkSync(real, configPath);
      return real;
    };

    it("counts as connected when it is, and is never written through", async () => {
      const real = link(codexEntryLines(URL));
      const install = await existing();
      expect(install).toMatchObject({ status: "ok", codexPermissions: { asksBefore: [] } });
      expect(install?.manualEditFile).toBeUndefined();
      vi.stubEnv("TANDEM_CLIENT_CONFIG_HOME", home);
      await runSetup({ apply: true, targets: ["codex"] });
      expect(said.join("\n")).toContain("Setup complete");
      expect((await scrub()).lines).toContain(`left ${configPath} as it was`);
      expect(fs.readFileSync(real, "utf8")).toBe(codexEntryLines(URL));
    });

    it("gives up on a link that goes round", async () => {
      fs.symlinkSync(configPath, configPath);
      expect(await existing()).toMatchObject({ status: "error" });
    });
  });

  it("only leaves Claude out when no Claude was asked for", () => {
    expect(leavesClaudeOut([])).toBe(false);
    expect(leavesClaudeOut(["codex", "claude-code"])).toBe(false);
    expect(leavesClaudeOut(["codex", "opencode"])).toBe(true);
  });

  it("tells a user whose settings make Codex ask exactly what to set", () => {
    const notes = codexSetupNotes(
      {
        transport: "http",
        url: URL,
        disabled: false,
        asksBefore: ["tandem_reply"],
        hidden: [],
        editsWithoutAsking: false,
      },
      configPath,
    ).join("\n");
    expect(notes).toContain("[mcp_servers.tandem.tools.tandem_reply]");
    expect(notes).not.toContain("tandem_comment");
    expect(notes).not.toContain("without asking");
  });

  it("doesn't say Codex can reply while a setting of the user's stops it", async () => {
    write(
      `${codexEntryLines(URL).replace('/mcp"\n', '/mcp"\ndisabled_tools = ["tandem_comment"]\n')}`,
    );
    vi.stubEnv("TANDEM_CLIENT_CONFIG_HOME", home);
    await runSetup({ apply: true, targets: ["codex"] });
    expect(said.join("\n")).toContain("hide Tandem tools it needs to answer you: tandem_comment");
    expect(said.join("\n")).not.toContain("without asking");
  });
});
