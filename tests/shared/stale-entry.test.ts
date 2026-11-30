/**
 * #1610 — the one rule for "does this install hold an entry a re-apply would
 * bring up to date", shared by the server's toast list and the wizard card.
 * Fourth cloud review, items 4 and 5: a stale channel entry counts only beside
 * a present, valid \`tandem\` entry Tandem wrote, because only then is the card
 * one Apply ticks (an invalid \`tandem\` entry locks the card; a missing one
 * leaves it unticked).
 */
import { describe, expect, it } from "vitest";

import type { ExistingMcpInstall } from "../../src/shared/integrations/contract.js";
import type { EntryCurrency } from "../../src/shared/integrations/entry-currency.js";
import { isReapplyStale } from "../../src/shared/integrations/stale-entry.js";

const STALE: EntryCurrency = { kind: "stale", fields: ["transport"] };
const install = (over: Partial<ExistingMcpInstall>): ExistingMcpInstall => ({
  target: { kind: "claude-code", label: "Claude Code", configPath: "/h/.claude.json" },
  status: "ok",
  ...over,
});
const channel = {
  channelEntry: { command: "/usr/bin/node", args: ["/x/dist/channel/index.js"] },
  channelValidation: { status: "valid" as const },
  channelCurrency: STALE,
};
const httpTandem = { type: "http", url: "http://127.0.0.1:3479/mcp" };

describe("isReapplyStale", () => {
  it("counts a stale channel entry beside a valid, current tandem entry", () => {
    expect(
      isReapplyStale(
        install({
          tandemEntry: httpTandem,
          tandemValidation: { status: "valid" },
          tandemCurrency: { kind: "current" },
          ...channel,
        }),
      ),
    ).toBe(true);
  });

  it("does not count a stale channel entry with no tandem entry", () => {
    expect(isReapplyStale(install({ ...channel }))).toBe(false);
  });

  it("does not count a stale channel entry beside an invalid tandem entry", () => {
    expect(
      isReapplyStale(
        install({
          tandemEntry: httpTandem,
          tandemValidation: { status: "invalid-url" },
          ...channel,
        }),
      ),
    ).toBe(false);
  });

  it("does not count anything on a Claude Code install whose tandem entry is npx (H2)", () => {
    expect(
      isReapplyStale(
        install({
          tandemEntry: { command: "npx", args: ["-y", "tandem-editor", "mcp-stdio"] },
          tandemValidation: { status: "valid" },
          tandemCurrency: { kind: "current" },
          ...channel,
        }),
      ),
    ).toBe(false);
  });
});
