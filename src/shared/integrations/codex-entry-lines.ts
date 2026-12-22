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

/** Tools a woken Codex starts with. It runs them unasked, unless the user's
 * settings say `prompt` or `writes` for every tool. */
export const CODEX_READ_TOOLS = ["tandem_checkInbox", "tandem_getTextContent"] as const;

export type CodexNeededTool = (typeof CODEX_REPLY_TOOLS | typeof CODEX_READ_TOOLS)[number];

/** The approval blocks alone, for a user to add to an entry of their own. */
export function codexApprovalLines(tools: readonly string[] = CODEX_REPLY_TOOLS): string {
  return tools
    .map((tool) => `[mcp_servers.tandem.tools.${tool}]\napproval_mode = "approve"\n`)
    .join("\n");
}

/** The same entry in one line, for inside the braces of `mcp_servers = { … }`. */
export function codexInlineEntry(url: string): string {
  const tools = CODEX_REPLY_TOOLS.map((tool) => `${tool} = { approval_mode = "approve" }`);
  return `tandem = { url = ${JSON.stringify(url)}, tools = { ${tools.join(", ")} } }`;
}

/** The entry Tandem adds, which is also what a user is shown to paste in. */
export function codexEntryLines(url: string): string {
  return `[mcp_servers.tandem]\nurl = ${JSON.stringify(url)}\n\n${codexApprovalLines()}`;
}
