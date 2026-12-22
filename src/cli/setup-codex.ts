import { PathRejectedError, TANDEM_MCP_ENDPOINT } from "../server/integrations/apply.js";
import { applyCodexConfig } from "../server/integrations/codex-config.js";
import type { CodexEntryState } from "../shared/integrations/codex-entry.js";
import { codexApprovalLines, codexEntryLines } from "../shared/integrations/codex-entry-lines.js";

const indent = (lines: string): string => lines.trimEnd().replace(/^(?=.)/gm, "      ");

/** What Codex may now do on its own, and what in the user's settings stops it. */
export function codexSetupNotes(entry: CodexEntryState, configPath: string): string[] {
  const notes: string[] = [];
  if (entry.disabled) {
    notes.push(
      "Its tandem entry says `enabled = false`, which was kept: Codex won't connect until you remove it.",
    );
  }
  if (entry.hidden.length > 0) {
    notes.push(`Your Codex settings hide these Tandem tools from it: ${entry.hidden.join(", ")}.`);
  }
  if (entry.asksBefore.length > 0) {
    notes.push(
      "Codex will stop and ask before it replies to you. To let it reply on its own, " +
        `have these settings in ${configPath}:\n\n${indent(codexApprovalLines(entry.asksBefore))}\n`,
    );
  } else {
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
  console.error("  \x1b[32m✓\x1b[0m Codex");
  if (!entry) return;
  for (const note of codexSetupNotes(entry, configPath)) console.error(`    ${note}`);
}

/** The lines to add by hand, when Tandem won't write to where the file is. */
export function codexByHandHint(err: unknown): string | null {
  if (!(err instanceof PathRejectedError)) return null;
  return `    To connect Codex yourself, have this in its config.toml:\n\n${indent(codexEntryLines(TANDEM_MCP_ENDPOINT))}\n`;
}
