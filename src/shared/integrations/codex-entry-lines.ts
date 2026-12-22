/**
 * The lines Tandem puts in Codex's `config.toml`, as text and nothing else, so
 * the setup window can show them to a user who has to add them by hand.
 */

/** Tools Codex may use without asking: they talk to the user about a document,
 * and none changes its text or touches a file. */
export const CODEX_REPLY_TOOLS = [
  "tandem_comment",
  "tandem_annotationReply",
  "tandem_reply",
  "tandem_resolveAnnotation",
  "tandem_editAnnotation",
] as const;

export type CodexReplyTool = (typeof CODEX_REPLY_TOOLS)[number];

/** The approval blocks alone, for a user to add to an entry of their own. */
export function codexApprovalLines(tools: readonly string[] = CODEX_REPLY_TOOLS): string {
  return tools
    .map((tool) => `[mcp_servers.tandem.tools.${tool}]\napproval_mode = "approve"\n`)
    .join("\n");
}

/** The entry Tandem adds, which is also what a user is shown to paste in. */
export function codexEntryLines(url: string): string {
  return `[mcp_servers.tandem]\nurl = ${JSON.stringify(url)}\n\n${codexApprovalLines()}`;
}
