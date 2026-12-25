// @vitest-environment happy-dom

import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";

import IntegrationTargetCard from "../../src/client/components/IntegrationTargetCard.svelte";
import { resultErrorText } from "../../src/client/utils/apply-result-text.js";
import {
  codexEntryLines,
  codexInlineEntry,
} from "../../src/shared/integrations/codex-entry-lines.js";
import type {
  CodexPermissions,
  ExistingMcpInstall,
} from "../../src/shared/integrations/contract.js";

afterEach(() => cleanup());

const URL = "http://127.0.0.1:3479/mcp";
const MAY: CodexPermissions = { asksBefore: [], hidden: [], editsWithoutAsking: false };

function card(over: Partial<ExistingMcpInstall>) {
  const install: ExistingMcpInstall = {
    target: { kind: "codex", label: "Codex", configPath: "/h/.codex/config.toml" },
    status: "ok",
    ...over,
  };
  const { container } = render(IntegrationTargetCard, {
    props: { install, selected: false, onToggle: () => {} },
  });
  return {
    status: container.querySelector(".itc-status")?.textContent ?? "",
    lines: container.querySelector(".itc-lines")?.textContent ?? null,
    locked: container.querySelector("input")?.disabled,
  };
}

const connected = (over: Partial<ExistingMcpInstall> = {}) => ({
  tandemEntry: { type: "http", url: URL },
  tandemValidation: { status: "valid" as const },
  codexPermissions: MAY,
  ...over,
});

describe("the Codex card", () => {
  it("says before connecting what Codex will do without asking", () => {
    for (const status of ["ok", "missing"] as const) {
      const { status: text, lines, locked } = card({ status });
      expect(text).toContain("comment, reply, and resolve or revise comments without asking");
      expect(text).toContain("asks before it edits");
      expect([lines, locked]).toEqual([null, false]);
    }
  });

  it("shows the lines to add when the file is one Tandem won't edit, and locks the card", () => {
    const { lines, locked } = card({ manualEditFile: "config.toml", codexHandEdit: "add" });
    expect(lines).toBe(codexEntryLines(URL).trimEnd());
    expect(locked).toBe(true);
  });

  it("gives the one-line form where a table of its own would break the file", () => {
    const { status, lines } = card({ manualEditFile: "config.toml", codexHandEdit: "add-inline" });
    expect(status).toContain("inside the braces after mcp_servers");
    expect(lines).toBe(codexInlineEntry(URL));
  });

  it("never gives lines to add to an entry they would break", () => {
    const asks = { codexPermissions: { ...MAY, asksBefore: ["tandem_reply" as const] } };
    for (const over of [{ manualEditFile: "config.toml" as const }, asks]) {
      const { status, lines } = card(connected({ ...over, codexHandEdit: "start-over" }));
      expect(status).toContain("delete the tandem entry");
      expect(lines).toBeNull();
    }
  });

  it("lists exactly the tools Codex would stop to ask about", () => {
    const { status, lines } = card(
      connected({
        codexPermissions: { ...MAY, asksBefore: ["tandem_reply"] },
        codexHandEdit: "approve",
      }),
    );
    expect(status).toContain("stop to ask before it replies");
    expect(lines).toBe('[mcp_servers.tandem.tools.tandem_reply]\napproval_mode = "approve"');
  });

  it("says when the user's settings hide a reply tool, switch it off, or let it edit", () => {
    expect(
      card(connected({ codexPermissions: { ...MAY, hidden: ["tandem_comment"] } })).status,
    ).toContain("hide tools it needs to answer you: tandem_comment");
    expect(card(connected({ tandemDisabled: true })).status).toContain("switched off in Codex");
    expect(
      card(connected({ codexPermissions: { ...MAY, editsWithoutAsking: true } })).status,
    ).toContain("edit without asking");
    expect(card(connected()).status).toBe("Already connected");
  });

  it("does not call an entry for another Tandem's address connected", () => {
    const old = { type: "http" as const, url: "http://127.0.0.1:4000/mcp" };
    expect(card(connected({ tandemEntry: old })).status).toContain("another address");
  });

  it("keeps the shared wording for a file that can't be read", () => {
    expect(card({ status: "malformed" }).status).toContain("we'll leave it alone");
  });

  it("explains a refusal in Codex's terms, not JSON's or OpenCode's", () => {
    for (const code of [
      "CONFIG_MALFORMED",
      "CONFIG_MANUAL_EDIT",
      "CONFIG_MANUAL_REMOVE",
      "TARGET_NOT_DETECTED",
    ] as const) {
      const text = resultErrorText({ id: "c", status: "error", code }, "codex");
      expect(text).toContain("Codex");
      expect(text).not.toMatch(/JSON|OpenCode/);
    }
  });
});
