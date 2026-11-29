import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  _setClaudeCodeBridgeForTests,
  buildMcpEntries,
} from "../../../src/server/integrations/apply.js";
import { currentEntryExpectation } from "../../../src/server/integrations/entry-expectation.js";
import { stdioTierFor } from "../../../src/server/integrations/stdio-entry-facts.js";
import {
  channelEntryCurrency,
  tandemEntryCurrency,
} from "../../../src/shared/integrations/entry-currency.js";

/**
 * #1610's tracked criterion: the evaluator must call CURRENT every shape the
 * writer emits. The issue exists because the writer changed shape and nothing
 * noticed the entries an older one left; if `buildMcpEntries` gains a shape the
 * evaluator does not know, this fails until `entry-currency.ts` learns it.
 */

const root = mkdtempSync(join(tmpdir(), "tandem-currency-pin-"));
const node = join(root, "bin", process.platform === "win32" ? "node.exe" : "node");
const bridge = join(root, "dist", "stdio-bridge", "index.js");
const channel = join(root, "dist", "channel", "index.js");
mkdirSync(join(bridge, ".."), { recursive: true });
writeFileSync(bridge, "");
const missingBridge = join(root, "missing", "dist", "stdio-bridge", "index.js");
const TOKEN = "p".repeat(40);

afterEach(() => _setClaudeCodeBridgeForTests(undefined));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the evaluator reads every writer shape as current (#1610)", () => {
  it.each([
    ["the bridge is available", bridge],
    ["the bridge is missing (npx floor)", missingBridge],
  ])("Claude Desktop, when %s", (_label, stdioBridgePath) => {
    const entries = buildMcpEntries(channel, {
      targetKind: "claude-desktop",
      token: TOKEN,
      withChannelShim: true,
      nodeBinary: node,
      stdioBridgePath,
    });
    const exp = { ...currentEntryExpectation(), desktopStdio: stdioTierFor(node, stdioBridgePath) };
    expect(tandemEntryCurrency("claude-desktop", entries.tandem, exp)).toEqual({ kind: "current" });
    expect(channelEntryCurrency(entries["tandem-channel"])).toEqual({ kind: "current" });
  });

  it.each([
    ["the bridge is writable", { command: node, script: bridge }],
    ["the bridge is not writable (direct HTTP)", null],
  ])("Claude Code, when %s", (_label, pair) => {
    _setClaudeCodeBridgeForTests(pair);
    const entries = buildMcpEntries(channel, {
      targetKind: "claude-code",
      token: TOKEN,
      withChannelShim: true,
      nodeBinary: node,
    });
    const exp = currentEntryExpectation();
    // The expectation agrees with the writer, both ways: the seam reaches the
    // verdict, so a bridge pair is a bridge verdict and no pair is not.
    expect(exp.claudeCodeBridgeWritable).toBe(pair !== null);
    expect(tandemEntryCurrency("claude-code", entries.tandem, exp)).toEqual({ kind: "current" });
    // The bridge is current whatever the verdict says.
    expect(
      tandemEntryCurrency("claude-code", entries.tandem, { ...exp, claudeCodeBridgeWritable: true })
        .kind,
    ).toBe(pair === null ? "stale" : "current");
    expect(channelEntryCurrency(entries["tandem-channel"])).toEqual({ kind: "current" });
  });

  it("the expectation's Desktop tier is the shape the writer emits with its defaults", () => {
    const entry = buildMcpEntries(channel, { targetKind: "claude-desktop", token: TOKEN }).tandem;
    const emitted = "command" in entry && entry.command === "npx" ? "npx" : "node-bridge";
    expect(currentEntryExpectation().desktopStdio).toBe(emitted);
    expect(tandemEntryCurrency("claude-desktop", entry, currentEntryExpectation())).toEqual({
      kind: "current",
    });
  });
});
