import {
  codexApprovalLines,
  codexEntryLines,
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

/** Read and well-formed files only: the card says the rest for every assistant. */
export function codexStatusLine(install: ExistingMcpInstall): CodexStatusLine {
  const may = install.codexPermissions;
  if (install.manualEditFile) {
    return {
      text: may
        ? "Tandem can't change its entry here, so set its address in config.toml by hand"
        : "Tandem can't edit this config.toml. To connect Codex, add these lines to it",
      family: "warning",
    };
  }
  if (!may) return { text: `Ready to connect. ${LETS_IT_REPLY}`, family: null };
  if (install.tandemDisabled) {
    return { text: "Connected, but switched off in Codex's own settings", family: "warning" };
  }
  if (may.hidden.length > 0) {
    return {
      text: `Connected, but your Codex settings hide tools it replies with: ${may.hidden.join(", ")}`,
      family: "warning",
    };
  }
  if (may.asksBefore.length > 0) {
    return {
      text: "Connected, but Codex will stop to ask before it replies. To let it reply on its own, have these settings in config.toml",
      family: "warning",
    };
  }
  return may.editsWithoutAsking
    ? { text: "Already connected. Your settings let it edit without asking", family: null }
    : { text: "Already connected", family: "success" };
}

/** `null` when there is nothing for the user to add. */
export function codexHandLines(install: ExistingMcpInstall): string | null {
  if (install.target.kind !== "codex") return null;
  const may = install.codexPermissions;
  const url = `${MCP_BASE_URL}/mcp`;
  if (install.manualEditFile) {
    return may
      ? `[mcp_servers.tandem]\nurl = ${JSON.stringify(url)}`
      : codexEntryLines(url).trimEnd();
  }
  if (!may || install.tandemDisabled || may.hidden.length > 0 || may.asksBefore.length === 0) {
    return null;
  }
  return codexApprovalLines(may.asksBefore).trimEnd();
}
