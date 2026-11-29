import { describe, expect, it, vi } from "vitest";
import {
  type CurrencyContext,
  reportChannelEntryCurrency,
  reportClaudeCodeNpxEntry,
  reportDesktopEntriesCurrency,
} from "../../src/cli/doctor-entry-currency.js";
import type { EntryExpectation } from "../../src/shared/integrations/entry-currency.js";

/**
 * #1610 review finding 1: a row's remedy names the setup step, and building it
 * asks whether the `tandem` CLI is on PATH (`makeCliAvailability`, a walk that
 * can take seconds on a network-share PATH). It is built only for a stale
 * entry, never for a current or foreign one.
 */

const BASE = "http://127.0.0.1:3479";
const exp: EntryExpectation = {
  mcpBase: BASE,
  claudeCodeBridgeWritable: true,
  desktopStdio: "npx",
  npxSpecVersion: "1.2.3",
};
const npx = (spec: string) => ({
  command: "npx",
  args: ["-y", spec, "mcp-stdio"],
  env: { TANDEM_URL: BASE },
});
const node = "/opt/x/bin/node";
const bridge = { command: node, args: ["/opt/x/dist/stdio-bridge/index.js"], env: {} };
const channel = { command: node, args: ["/opt/x/dist/channel/index.js"], env: {} };

function ctx(): CurrencyContext & { warns: unknown[]; passes: string[] } {
  const warns: unknown[] = [];
  const passes: string[] = [];
  return {
    warns,
    passes,
    r: { pass: (m) => passes.push(m), warn: (...a) => warns.push(a) },
    setupStep: vi.fn(() => "run `tandem setup --apply`"),
    entryExpectation: async () => exp,
  };
}

describe("the remedy is built only for a stale entry (#1610 review 1)", () => {
  it.each<[string, unknown]>([
    ["the current bridge", bridge],
    ["the npx pin this build writes", npx("tandem-editor@1.2.3")],
    ["a foreign entry", { command: "/opt/other" }],
  ])("Claude Desktop: %s", async (_label, tandem) => {
    const c = ctx();
    await reportDesktopEntriesCurrency(
      c,
      { mcpServers: { tandem, "tandem-channel": channel } },
      "",
      false,
    );
    expect(c.warns).toEqual([]);
    expect(c.setupStep).not.toHaveBeenCalled();
  });

  it("Claude Code: the channel entry", () => {
    const c = ctx();
    reportChannelEntryCurrency(c, "claude-code", channel, false);
    expect(c.warns).toEqual([]);
    expect(c.setupStep).not.toHaveBeenCalled();
  });

  it("Claude Code: an npx entry this build would not replace", async () => {
    const c = {
      ...ctx(),
      entryExpectation: async () => ({ ...exp, claudeCodeBridgeWritable: false }),
    };
    await reportClaudeCodeNpxEntry(c, npx("tandem-editor@1.2.3"), false);
    expect(c.setupStep).not.toHaveBeenCalled();
  });

  it("positive control: a stale entry builds it once", async () => {
    const c = ctx();
    await reportDesktopEntriesCurrency(
      c,
      { mcpServers: { tandem: npx("tandem-editor@0.0.1") } },
      "",
      false,
    );
    expect(c.warns).toHaveLength(1);
    expect(c.setupStep).toHaveBeenCalledTimes(1);
  });

  // PR #2615 cloud review 1: setup refuses an oversize config, so it is never named.
  it("an oversize config gets the oversize remedy, not the setup step", async () => {
    const c = ctx();
    await reportDesktopEntriesCurrency(
      c,
      { mcpServers: { tandem: npx("tandem-editor@0.0.1") } },
      "",
      true,
    );
    expect(c.warns).toHaveLength(1);
    expect(c.setupStep).not.toHaveBeenCalled();
  });
});
