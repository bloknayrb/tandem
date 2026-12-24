import {
  codexApprovalLines,
  codexEntryLines,
  codexInlineEntry,
} from "../../shared/integrations/codex-entry-lines.js";
import type { ExistingMcpInstall } from "../../shared/integrations/contract.js";
import { MCP_BASE_URL } from "../utils/backend-ports.js";

/** What the setup window's Codex card says, and the lines it shows to add by hand. */
interface CodexStatusLine {
  text: string;
  family: "success" | "warning" | null;
}

const LETS_IT_REPLY =
  "Codex will read, comment, reply, and resolve or revise comments without asking. It asks before it edits a document, unless your Codex settings allow that.";

const DELETE_ENTRY =
  "delete the tandem entry under mcp_servers in config.toml, then open this window again";

function blockedText(install: ExistingMcpInstall): string {
  switch (install.codexHandEdit) {
    case "add-inline":
      return "Tandem can't edit this config.toml. To connect Codex, add this inside the braces after mcp_servers, with a comma between servers";
    case "start-over":
      return `Tandem can't change its entry here. To connect Codex, ${DELETE_ENTRY}`;
    default:
      return "Tandem can't edit this config.toml. To connect Codex, add these lines at its end";
  }
}

function portOf(url: string | undefined): string | null {
  return url !== undefined && URL.canParse(url) ? new URL(url).port : null;
}

/** Read and well-formed files only: the card says the rest for every assistant. */
export function codexStatusLine(install: ExistingMcpInstall): CodexStatusLine {
  const may = install.codexPermissions;
  if (install.manualEditFile) return { text: blockedText(install), family: "warning" };
  if (!may) return { text: `Ready to connect. ${LETS_IT_REPLY}`, family: null };
  if (portOf(install.tandemEntry?.url) !== portOf(MCP_BASE_URL)) {
    return {
      text: "Connected to another address, so Codex doesn't reach this Tandem. Connect it again to update that",
      family: "warning",
    };
  }
  if (install.tandemDisabled) {
    return { text: "Connected, but switched off in Codex's own settings", family: "warning" };
  }
  if (may.hidden.length > 0) {
    return {
      text: `Connected, but your Codex settings hide tools it needs to answer you: ${may.hidden.join(", ")}`,
      family: "warning",
    };
  }
  if (may.asksBefore.length > 0) {
    const fix =
      install.codexHandEdit === "start-over"
        ? DELETE_ENTRY
        : "add these settings at the end of config.toml";
    return {
      text: `Connected, but Codex will stop to ask before it replies. To let it reply on its own, ${fix}`,
      family: "warning",
    };
  }
  return may.editsWithoutAsking
    ? { text: "Already connected. Your settings let it edit without asking", family: null }
    : { text: "Already connected", family: "success" };
}

/** `null` when there is nothing for the user to add. */
export function codexHandLines(install: ExistingMcpInstall): string | null {
  const url = `${MCP_BASE_URL}/mcp`;
  const may = install.codexPermissions;
  switch (install.codexHandEdit) {
    case "add":
      return codexEntryLines(url).trimEnd();
    case "add-inline":
      return codexInlineEntry(url);
    case "approve":
      if (!may || install.tandemDisabled || may.hidden.length > 0) return null;
      return codexApprovalLines(may.asksBefore).trimEnd();
    default:
      return null;
  }
}
