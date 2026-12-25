import { TANDEM_MCP_ENDPOINT } from "../server/integrations/apply.js";
import { applyCodexConfig, inspectCodexConfig } from "../server/integrations/codex-config.js";
import type { CodexEntryState } from "../shared/integrations/codex-entry.js";
import {
  codexApprovalLines,
  codexEntryLines,
  codexInlineEntry,
} from "../shared/integrations/codex-entry-lines.js";
import type { CodexHandEdit } from "../shared/integrations/contract.js";

const indent = (lines: string): string => lines.trimEnd().replace(/^(?=.)/gm, "      ");

const RERUN = "then run `tandem setup --apply --target=codex` again";

/** What Codex may now do on its own, and what in the user's settings stops it. */
export function codexSetupNotes(
  entry: CodexEntryState,
  configPath: string,
  handEdit?: CodexHandEdit,
): string[] {
  const notes: string[] = [];
  if (entry.disabled) {
    notes.push(
      "Its tandem entry says `enabled = false`, which was kept: Codex won't connect until you remove it.",
    );
  }
  if (entry.hidden.length > 0) {
    notes.push(
      `Your Codex settings hide Tandem tools it needs to answer you: ${entry.hidden.join(", ")}.`,
    );
  }
  if (entry.asksBefore.length > 0) {
    notes.push(
      handEdit === "start-over"
        ? "Codex will stop and ask before it replies to you. To let it reply on its own, " +
            `delete the tandem entry from ${configPath}, ${RERUN}.`
        : "Codex will stop and ask before it replies to you. To let it reply on its own, " +
            `add these settings at the end of ${configPath}:\n\n${indent(codexApprovalLines(entry.asksBefore))}\n`,
    );
  } else if (notes.length === 0) {
    notes.push(
      "Codex can read, comment, reply, and resolve or revise comments without asking.",
      entry.editsWithoutAsking
        ? "Your Codex settings also let it edit documents without asking."
        : "It asks before it edits a document.",
    );
  }
  notes.push("Restart Codex if it is open.");
  return notes;
}

/** `tandem setup --apply` for Codex. Throws on refusal, like the other writers. */
export async function connectCodex(configPath: string): Promise<void> {
  const { entry } = await applyCodexConfig(configPath, TANDEM_MCP_ENDPOINT);
  const { handEdit } = inspectCodexConfig(configPath, TANDEM_MCP_ENDPOINT);
  console.error("  \x1b[32m✓\x1b[0m Codex");
  for (const note of codexSetupNotes(entry, configPath, handEdit?.how)) {
    console.error(`    ${note}`);
  }
}

/** How to connect Codex by hand, when Tandem won't change the file. */
export function codexByHandHint(configPath: string): string | null {
  const { handEdit } = inspectCodexConfig(configPath, TANDEM_MCP_ENDPOINT);
  if (!handEdit?.blocked) return null;
  switch (handEdit.how) {
    case "add":
      return `    To connect Codex yourself, add this at the end of the file:\n\n${indent(codexEntryLines(TANDEM_MCP_ENDPOINT))}\n`;
    case "add-inline":
      return (
        "    To connect Codex yourself, add this inside the braces after mcp_servers, " +
        `with a comma between servers:\n\n${indent(codexInlineEntry(TANDEM_MCP_ENDPOINT))}\n`
      );
    default:
      return `    To connect Codex, delete the tandem entry under mcp_servers from the file, ${RERUN}.`;
  }
}
