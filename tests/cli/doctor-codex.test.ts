import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkCodexMcpConfigOutcome } from "../../src/cli/doctor-codex.js";
import { codexEntryLines } from "../../src/shared/integrations/codex-entry-lines.js";

const PORT = 3479;
const LINES = codexEntryLines(`http://127.0.0.1:${PORT}/mcp`);

describe("doctor's Codex check", () => {
  let home: string;
  let configPath: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-doctor-codex-"));
    configPath = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const check = (text?: string) => {
    if (text !== undefined) fs.writeFileSync(configPath, text);
    return checkCodexMcpConfigOutcome(PORT, { homeOverride: home });
  };

  it("says nothing without a Codex, and does not nag one that isn't connected", () => {
    expect(check()).toMatchObject({ status: "pass", data: { state: "not-connected" } });
    expect(check('model = "x"\n')).toMatchObject({ status: "pass" });
    fs.rmSync(path.dirname(configPath), { recursive: true });
    expect(check()).toBeNull();
  });

  it("passes what setup writes, and the same address by another name", () => {
    expect(check(LINES)).toMatchObject({ status: "pass", data: { state: "connected" } });
    expect(check(LINES.replace("127.0.0.1", "localhost"))).toMatchObject({ status: "pass" });
  });

  it.each([
    ["disabled", LINES.replace('/mcp"\n', '/mcp"\nenabled = false\n')],
    ["other-address", LINES.replace(String(PORT), "4000")],
    ["other-address", '[mcp_servers.tandem]\ncommand = "npx"\n'],
    ["unusable", "[mcp_servers.tandem]\nenabled = true\n"],
    ["asks", `[mcp_servers.tandem]\nurl = "http://127.0.0.1:${PORT}/mcp"\n`],
    ["asks", LINES.replace('/mcp"\n', '/mcp"\ndefault_tools_approval_mode = "prompt"\n')],
    ["hidden", LINES.replace('/mcp"\n', '/mcp"\ndisabled_tools = ["tandem_reply"]\n')],
  ])("warns with a fix: %s", (state, text) => {
    expect(check(text)).toMatchObject({
      status: "warn",
      fix: expect.any(String),
      data: { state },
    });
  });

  it.skipIf(process.platform === "win32")("reads the file a link points to, as Codex does", () => {
    const real = path.join(home, "dotfiles.toml");
    fs.writeFileSync(real, LINES);
    fs.symlinkSync(real, configPath);
    expect(check()).toMatchObject({ status: "pass", data: { state: "connected" } });
  });

  it("never repeats a key from beside a mistake", () => {
    const outcome = check('[mcp_servers.other.env]\nKEY = "sk-canary" oops\n');
    expect(outcome).toMatchObject({ status: "warn", data: { state: "malformed" } });
    expect(JSON.stringify(outcome)).not.toContain("canary");
  });

  it("refuses a relative or network CODEX_HOME", () => {
    for (const [codexHomeOverride, state] of [
      [".codex", "relative-home"],
      ["\\\\attacker\\share", "unsafe-path"],
      ["//attacker/share", "unsafe-path"],
    ]) {
      expect(checkCodexMcpConfigOutcome(PORT, { codexHomeOverride })).toMatchObject({
        status: "warn",
        data: { state },
      });
    }
  });
});
